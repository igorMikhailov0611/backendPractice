import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { JobScheduler } from '@/core/jobs/job-scheduler.service';
import { StorageAdapter } from '@/core/storage/storage.adapter';

import { elapsedMs } from './history-access';
import {
  Transformation,
  TransformationStorageStatus,
} from './transformation.entity';

/** Spec §5: "every 24 hours". A late run harms nobody: SavedResultReader checks a file's expiry itself. */
export const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Files deleted at the same time. */
export const RETENTION_BATCH_SIZE = 20;
/** Rows without a file, deleted by one statement. Larger: no storage call is involved. */
export const RETENTION_ROW_BATCH_SIZE = 500;

export interface RetentionSummary {
  /** Files whose own period ended. Their rows stay. */
  files: number;
  /** History rows deleted, with or without a file. */
  rows: number;
  /** Still there: storage did not answer. The next run tries them again. */
  skipped: number;
}

/** What a deletion needs to know about a row, and what its log line says. */
interface DueRow {
  id: string;
  user_id: string;
  output_size: number | null;
}
interface DueFile extends DueRow {
  stored_file_key: string;
}
type Target = 'file' | 'history';

/**
 * Deletes what is past its time (history doc 1.3.5, storage doc 1.3.5), in three passes:
 *
 * 1. files past `stored_file_until`: the row stays, as if the result had never been saved;
 * 2. rows older than the history period that still have a file: the file, then the row;
 * 3. rows older than the history period without a file. Last, so it also gets the rows pass 1 has just
 *    cleared; separate, so storage being down does not stop it.
 *
 * FILE BEFORE ROW, like TransformationsEraser: the row's key is the only way to the file. A crash in
 * between is harmless: the next run gets `not_found`, which counts as deleted, and finishes the row.
 * Several instances may run it at once for the same reason; nothing is locked.
 *
 * `pending` rows are left alone, however old: SavedResultUploader may be writing their object right now,
 * and deleting the row under it could leave that object behind. It settles each one within 24 hours.
 */
@Injectable()
export class TransformationRetention implements OnApplicationBootstrap {
  private readonly logger = new Logger(TransformationRetention.name);

  constructor(
    @InjectRepository(Transformation)
    private readonly transformations: Repository<Transformation>,
    private readonly storage: StorageAdapter,
    private readonly scheduler: JobScheduler,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    // Also at the start: a timer of 24 hours never fires in a process that is restarted every day.
    this.scheduler.every(
      'transformation-retention',
      RETENTION_INTERVAL_MS,
      () => this.tick(),
      { atStart: true },
    );
  }

  /** One run over everything that is due. Public so tests can run it at an exact moment. */
  async tick(): Promise<RetentionSummary> {
    // Left out of the next batches, or a few files that cannot be deleted would block all the others.
    // Shared by both file passes: a file that failed in the first is not asked for again in the second.
    const skipped: string[] = [];

    const files = await this.deleteFiles(
      'file',
      skipped,
      () => this.expiredFiles(skipped),
      (ids) => this.clear(ids),
    );
    const rowsWithFile = await this.deleteFiles(
      'history',
      skipped,
      () => this.oldRowsWithFile(skipped),
      (ids) => this.transformations.delete({ id: In(ids) }),
    );
    const rowsWithoutFile = await this.deleteRowsWithoutFile();

    return {
      files,
      rows: rowsWithFile + rowsWithoutFile,
      skipped: skipped.length,
    };
  }

  /** Batch after batch: the files, then `finish` for the rows whose file is really gone. */
  private async deleteFiles(
    target: Target,
    skipped: string[],
    nextBatch: () => Promise<DueFile[]>,
    finish: (ids: string[]) => Promise<unknown>,
  ): Promise<number> {
    let deleted = 0;
    for (;;) {
      const batch = await nextBatch();
      if (batch.length === 0) return deleted;

      const results = await Promise.all(
        batch.map(async (row) => {
          const started = performance.now();
          const { status } = await this.storage.delete(row.stored_file_key);
          return { row, status, durationMs: elapsedMs(started) };
        }),
      );
      const gone = results.filter(({ status }) => status !== 'unavailable');
      const failed = results.filter(({ status }) => status === 'unavailable');

      for (const { row, durationMs } of failed) {
        skipped.push(row.id);
        this.logger.warn(
          this.audit(target, row, 'storage_unavailable', durationMs),
        );
      }
      // Not one worked: storage is down. Asking for thousands more would only take hours of timeouts.
      if (gone.length === 0) return deleted;

      await finish(gone.map(({ row }) => row.id));
      for (const { row, durationMs } of gone) {
        this.logger.log(this.audit(target, row, 'success', durationMs));
      }
      deleted += gone.length;
    }
  }

  private async deleteRowsWithoutFile(): Promise<number> {
    let deleted = 0;
    for (;;) {
      const started = performance.now();
      // A CTE: TypeORM returns `[rows, count]` for a bare DELETE, but plain rows for a SELECT.
      // DELETE has no LIMIT in Postgres, hence the inner SELECT.
      const rows = await this.transformations.query<DueRow[]>(
        `WITH deleted AS (
           DELETE FROM transformations
           WHERE id IN (
             SELECT id FROM transformations
             WHERE created_at <= now() - make_interval(hours => $1)
               AND stored_file_key IS NULL
             ORDER BY created_at
             LIMIT $2
           )
           RETURNING id, user_id, output_size
         )
         SELECT id, user_id, output_size FROM deleted`,
        [this.historyHours(), RETENTION_ROW_BATCH_SIZE],
      );
      const durationMs = elapsedMs(started);
      for (const row of rows) {
        this.logger.log(this.audit('history', row, 'success', durationMs));
      }
      deleted += rows.length;
      if (rows.length < RETENTION_ROW_BATCH_SIZE) return deleted;
    }
  }

  /** The first to expire first, through IDX_transformations_storage_status_until. */
  private expiredFiles(skipped: string[]): Promise<DueFile[]> {
    return this.transformations.query(
      `SELECT id, user_id, output_size, stored_file_key FROM transformations
       WHERE storage_status = 'available'
         AND stored_file_until <= now()
         AND id <> ALL($1::uuid[])
       ORDER BY stored_file_until
       LIMIT $2`,
      [skipped, RETENTION_BATCH_SIZE],
    );
  }

  /**
   * The oldest first, through IDX_transformations_created. Mostly `error` rows, whose upload may have
   * arrived after all; `available` ones only if the history period was shortened after they were saved.
   */
  private oldRowsWithFile(skipped: string[]): Promise<DueFile[]> {
    return this.transformations.query(
      `SELECT id, user_id, output_size, stored_file_key FROM transformations
       WHERE created_at <= now() - make_interval(hours => $3)
         AND stored_file_key IS NOT NULL
         AND storage_status <> 'pending'
         AND id <> ALL($1::uuid[])
       ORDER BY created_at
       LIMIT $2`,
      [skipped, RETENTION_BATCH_SIZE, this.historyHours()],
    );
  }

  /** All at once: CHK_transformations_storage_fields allows `not_requested` only with empty fields. */
  private async clear(ids: string[]): Promise<void> {
    await this.transformations.update(
      { id: In(ids), storageStatus: TransformationStorageStatus.Available },
      {
        storageStatus: TransformationStorageStatus.NotRequested,
        storedFileKey: null,
        storedFileUntil: null,
      },
    );
  }

  /** Hours, not days: for Postgres a day can last 23 or 25 hours when the clocks change. */
  private historyHours(): number {
    return Number(this.config.get('TRANSFORM_HISTORY_RETENTION_DAYS')) * 24;
  }

  /** Storage doc 1.5. Never the key: it opens the file. `size` is null for a failed conversion. */
  private audit(
    target: Target,
    row: DueRow,
    result: string,
    durationMs: number,
  ): string {
    return (
      `transformation.delete target=${target} userId=${row.user_id} transformationId=${row.id} ` +
      `size=${row.output_size} result=${result} durationMs=${durationMs}`
    );
  }
}
