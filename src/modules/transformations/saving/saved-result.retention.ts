import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';

import { JobScheduler } from '@/core/jobs/job-scheduler.service';
import { StorageAdapter } from '@/core/storage/storage.adapter';

import {
  Transformation,
  TransformationStorageStatus,
} from '../history/transformation.entity';

/** Spec §5: "every 24 hours. Prunes saved transformation artifacts older than 90 days". */
export const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const RETENTION_DAYS = 90;
/** Files deleted at the same time. */
export const RETENTION_BATCH_SIZE = 20;

export interface RetentionSummary {
  expired: number;
  /** Still there: storage did not answer. The next run tries them again. */
  skipped: number;
}

/**
 * Deletes saved results after 90 days (plan D5). The history row stays, as `expired`.
 *
 * FILE BEFORE ROW, like TransformationsEraser: the row's key is the only way to the file. A crash in
 * between is harmless: the next run gets `not_found`, which counts as deleted, and updates the row.
 * Several instances may run it at once for the same reason; nothing is locked.
 *
 * `failed` rows too: their upload may have arrived after we stopped waiting for it. `pending` ones never:
 * SavedResultUploader turns them into `stored` or `failed` within a day.
 */
@Injectable()
export class SavedResultRetention implements OnApplicationBootstrap {
  private readonly logger = new Logger(SavedResultRetention.name);

  constructor(
    @InjectRepository(Transformation)
    private readonly transformations: Repository<Transformation>,
    private readonly storage: StorageAdapter,
    private readonly scheduler: JobScheduler,
  ) {}

  onApplicationBootstrap(): void {
    // Also at the start: a timer of 24 hours never fires in a process that is restarted every day.
    this.scheduler.every(
      'saved-result-retention',
      RETENTION_INTERVAL_MS,
      () => this.tick(),
      { atStart: true },
    );
  }

  /** One run over everything that is due. Public so tests can run it at an exact moment. */
  async tick(): Promise<RetentionSummary> {
    let expired = 0;
    // Left out of the next batches, or a few files that cannot be deleted would block all the others.
    const skipped: string[] = [];

    for (;;) {
      const batch = await this.due(skipped);
      if (batch.length === 0) break;

      const results = await Promise.all(
        batch.map(({ storage_key }) => this.storage.delete(storage_key)),
      );
      const gone = batch.filter((_, i) => results[i].status !== 'unavailable');
      if (gone.length > 0) await this.expire(gone.map(({ id }) => id));
      expired += gone.length;
      for (const row of batch) if (!gone.includes(row)) skipped.push(row.id);

      // Not one worked: storage is down. Asking for thousands more would only take hours of timeouts.
      if (gone.length === 0) break;
    }

    if (expired > 0 || skipped.length > 0) {
      this.logger.log(
        `transformation.retention expired=${expired} skipped=${skipped.length}`,
      );
    }
    return { expired, skipped: skipped.length };
  }

  /** The oldest first, through IDX_transformations_storage_retention. */
  private due(
    skipped: string[],
  ): Promise<{ id: string; storage_key: string }[]> {
    return this.transformations.query(
      `SELECT id, storage_key FROM transformations
       WHERE storage_key IS NOT NULL
         AND storage_status IN ('stored', 'failed')
         AND completed_at < now() - make_interval(days => $1)
         AND id <> ALL($2::uuid[])
       ORDER BY completed_at
       LIMIT $3`,
      [RETENTION_DAYS, skipped, RETENTION_BATCH_SIZE],
    );
  }

  /** Both columns at once: CHK_transformations_storage_key allows `expired` only without a key. */
  private async expire(ids: string[]): Promise<void> {
    await this.transformations.update(
      { id: In(ids), storageKey: Not(IsNull()) },
      {
        storageStatus: TransformationStorageStatus.Expired,
        storageKey: null,
      },
    );
  }
}
