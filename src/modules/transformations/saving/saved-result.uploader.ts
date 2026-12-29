import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { JobScheduler } from '@/core/jobs/job-scheduler.service';
import { StorageAdapter } from '@/core/storage/storage.adapter';
import { KeptFiles } from '@/core/temp/kept-files';

import { elapsedMs } from '../history/history-access';
import {
  type StorageErrorCode,
  Transformation,
  TransformationStorageStatus,
} from '../history/transformation.entity';
import { TransformerRegistry } from '../transformer-registry';
import { fileNameOf, storageKeyOf } from './storage-key';

export const UPLOAD_INTERVAL_MS = 15_000;
/** How long storage may be down before a save is given up. */
export const GIVE_UP_AFTER_HOURS = 24;
/** Rows read, or files looked up, by one query. */
export const UPLOAD_BATCH_SIZE = 20;
/**
 * A file is kept BEFORE its row is committed, so a young file without a row is normal. An older one
 * belongs to a request that failed or to a deleted account.
 */
export const ROW_GRACE_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** What happened to one row or file. `retry` = it is still waiting for the next pass. */
type Outcome = 'available' | 'retry' | 'failed' | 'discarded';

export type UploadSummary = Record<Outcome, number>;

/**
 * Uploads kept results to storage (storage doc 1.3.1, step 5 of `save=true`).
 *
 * The `pending` rows are the queue. The key is already in the row, so an upload can be repeated: it writes
 * the same object again, never a second one. The local file goes LAST: after a crash at any point, the
 * next pass still has everything it needs.
 *
 * One file at a time, because `StorageAdapter.write` takes the whole file: at most one result
 * (TRANSFORM_MAX_OUTPUT_BYTES) is in memory.
 *
 * ONE API INSTANCE, or several that share TRANSFORM_TEMP_DIR: a copy on another machine's disk would look
 * lost here.
 */
@Injectable()
export class SavedResultUploader implements OnApplicationBootstrap {
  private readonly logger = new Logger(SavedResultUploader.name);

  constructor(
    @InjectRepository(Transformation)
    private readonly transformations: Repository<Transformation>,
    private readonly kept: KeptFiles,
    private readonly storage: StorageAdapter,
    private readonly registry: TransformerRegistry,
    private readonly scheduler: JobScheduler,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    this.scheduler.every('saved-result-upload', UPLOAD_INTERVAL_MS, () =>
      this.tick(),
    );
  }

  /** One pass. Public so tests can run it at an exact moment. */
  async tick(): Promise<UploadSummary> {
    const summary: UploadSummary = {
      available: 0,
      retry: 0,
      failed: await this.giveUp(),
      discarded: 0,
    };
    await this.uploadPending(summary);
    await this.sweep(summary);
    return summary;
  }

  /** The oldest first. */
  private async uploadPending(summary: UploadSummary): Promise<void> {
    // Left out of the next batches: they are still `pending`, so the query would return them for ever.
    const waiting: string[] = [];
    for (;;) {
      const batch = await this.transformations.find({
        where: {
          storageStatus: TransformationStorageStatus.Pending,
          id: Not(In(waiting)),
        },
        order: { createdAt: 'ASC' },
        take: UPLOAD_BATCH_SIZE,
      });
      if (batch.length === 0) return;

      let retried = 0;
      for (const row of batch) {
        const outcome = await this.upload(row);
        summary[outcome]++;
        if (outcome === 'retry') {
          retried++;
          waiting.push(row.id);
        }
      }
      // Not one worked: storage is down. Asking for thousands more would only take hours of timeouts.
      if (retried === batch.length) return;
    }
  }

  private async upload(row: Transformation): Promise<Outcome> {
    const started = performance.now();
    const key = row.storedFileKey!; // CHK_transformations_storage_fields
    const name = fileNameOf(key);
    const audit = (result: string) =>
      `transformation.save userId=${row.userId} transformationId=${row.id} ` +
      `size=${row.outputSize} result=${result} durationMs=${elapsedMs(started)}`;

    const copy = await this.kept.read(name);
    if (copy.status === 'missing') {
      // Waiting would not bring it back.
      await this.setError(row.id, 'copy_lost');
      this.logger.error(audit('copy_lost'));
      return 'failed';
    }
    if (copy.status === 'unavailable') {
      this.logger.warn(audit('retry'));
      return 'retry';
    }
    const written = await this.storage.write(key, copy.bytes, this.typeOf(row));
    if (written.status !== 'written') {
      this.logger.warn(audit('retry'));
      return 'retry';
    }

    // Only from `pending`: whatever changed the row during the upload has the last word.
    const { affected } = await this.transformations.update(
      { id: row.id, storageStatus: TransformationStorageStatus.Pending },
      {
        storageStatus: TransformationStorageStatus.Available,
        storedFileUntil: this.untilOf(row),
      },
    );
    // The account was deleted while we were uploading. Its eraser ran before our object existed, so
    // nobody else will ever delete it.
    if (!affected && !(await this.transformations.existsBy({ id: row.id }))) {
      return this.discard(name);
    }

    await this.kept.remove(name);
    this.logger.log(audit('success'));
    return 'available';
  }

  /**
   * Copies no `pending` row is waiting for: a crash or a failed request left them, or the save was given
   * up. No row knows about the first kind, so only the folder itself can show them.
   */
  private async sweep(summary: UploadSummary): Promise<void> {
    const old = (await this.kept.list())
      .filter(({ ageMs }) => ageMs >= ROW_GRACE_MS)
      .map(({ name }) => name);

    for (let i = 0; i < old.length; i += UPLOAD_BATCH_SIZE) {
      const names = old.slice(i, i + UPLOAD_BATCH_SIZE);
      const rows = await this.transformations.find({
        where: { storedFileKey: In(names.map(storageKeyOf)) },
        select: { id: true, storedFileKey: true, storageStatus: true },
      });
      const statusOf = new Map(
        rows.map((row) => [row.storedFileKey, row.storageStatus]),
      );
      for (const name of names) {
        const status = statusOf.get(storageKeyOf(name));
        if (status === TransformationStorageStatus.Pending) continue;
        if (status === undefined) {
          summary[await this.discard(name)]++;
        } else {
          // The row knows the key, so its object is not our concern: only the local copy is left over.
          await this.kept.remove(name);
          summary.discarded++;
        }
      }
    }
  }

  /**
   * The file's own period starts now, but the history row, and the file with it, is deleted a fixed time
   * after `created_at`. The earlier moment counts: a client must not be promised a file that goes sooner.
   */
  private untilOf({ createdAt }: Transformation): Date {
    const days = (
      key:
        | 'TRANSFORM_RESULT_RETENTION_DAYS'
        | 'TRANSFORM_HISTORY_RETENTION_DAYS',
    ) => Number(this.config.get(key)) * DAY_MS;
    return new Date(
      Math.min(
        Date.now() + days('TRANSFORM_RESULT_RETENTION_DAYS'),
        createdAt.getTime() + days('TRANSFORM_HISTORY_RETENTION_DAYS'),
      ),
    );
  }

  /** No row: the object must not exist either. The local file is our only note of it, so it goes last. */
  private async discard(name: string): Promise<'retry' | 'discarded'> {
    const { status } = await this.storage.delete(storageKeyOf(name));
    if (status === 'unavailable') return 'retry';
    await this.kept.remove(name);
    return 'discarded';
  }

  /** The key stays: an earlier upload that timed out may still have arrived. */
  private async setError(id: string, code: StorageErrorCode): Promise<void> {
    await this.transformations.update(
      { id, storageStatus: TransformationStorageStatus.Pending },
      {
        storageStatus: TransformationStorageStatus.Error,
        storageErrorCode: code,
      },
    );
  }

  /** Storage was down for a day. The conversion itself stays `success`. */
  private async giveUp(): Promise<number> {
    // A CTE: TypeORM returns `[rows, count]` for a bare UPDATE, but plain rows for a SELECT.
    const rows = await this.transformations.query<
      { id: string; user_id: string; output_size: number }[]
    >(
      `WITH given_up AS (
         UPDATE transformations
         SET storage_status = 'error', storage_error_code = 'storage_unavailable'
         WHERE storage_status = 'pending' AND completed_at < now() - make_interval(hours => $1)
         RETURNING id, user_id, output_size
       )
       SELECT id, user_id, output_size FROM given_up`,
      [GIVE_UP_AFTER_HOURS],
    );
    for (const { id, user_id, output_size } of rows) {
      this.logger.error(
        `transformation.save userId=${user_id} transformationId=${id} size=${output_size} result=storage_unavailable`,
      );
    }
    return rows.length;
  }

  private typeOf(row: Transformation): string {
    const direction = this.registry.find(
      row.type,
      row.sourceFormat,
      row.targetFormat,
    );
    // Unknown only if a format was removed after the conversion.
    return direction?.contentType ?? 'application/octet-stream';
  }
}
