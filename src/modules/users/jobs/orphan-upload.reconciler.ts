import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { JobScheduler } from '@/core/jobs/job-scheduler.service';
import { StorageAdapter } from '@/core/storage/storage.adapter';

import { StorageCleanupJob } from '../entities/storage-cleanup-job.entity';
import { PHOTO_KEY_PREFIX } from '../user-photo.service';

/** Update doc 1.6: "deletes unconfirmed objects older than one hour". */
export const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;
export const ORPHAN_INTERVAL_MS = 60 * 60 * 1000;
/** Keys per INSERT: keeps one statement's parameter array bounded. */
const CHUNK = 500;

export interface ReconcileSummary {
  listed: number;
  queued: number;
  storageUnavailable: boolean;
}

/**
 * Finds photo objects no profile references, and queues them as `orphan_upload` cleanup jobs
 * (update doc "Partial failures": an object was written, the profile transaction rolled back, and
 * the immediate delete was missed too).
 *
 * Why the 1-hour age: an upload writes its object BEFORE the transaction that points the profile at
 * it. A young unreferenced object may be an upload still in flight; deleting it would leave that
 * profile pointing at nothing. One hour is far longer than any request.
 *
 * It only QUEUES; the cleanup worker deletes (and re-checks `users.photo_key` right before deleting).
 */
@Injectable()
export class OrphanUploadReconciler implements OnApplicationBootstrap {
  private readonly logger = new Logger(OrphanUploadReconciler.name);

  constructor(
    @InjectRepository(StorageCleanupJob)
    private readonly jobs: Repository<StorageCleanupJob>,
    private readonly storage: StorageAdapter,
    private readonly scheduler: JobScheduler,
  ) {}

  onApplicationBootstrap(): void {
    this.scheduler.every('orphan-upload-reconciler', ORPHAN_INTERVAL_MS, () =>
      this.tick(),
    );
  }

  async tick(now = new Date()): Promise<ReconcileSummary> {
    const cutoff = new Date(now.getTime() - ORPHAN_MIN_AGE_MS);
    const listing = await this.storage.listOlderThan(PHOTO_KEY_PREFIX, cutoff);
    if (listing.status !== 'listed') {
      this.logger.warn('storage.unavailable op=orphan_reconcile');
      return { listed: 0, queued: 0, storageUnavailable: true };
    }

    let queued = 0;
    for (let i = 0; i < listing.keys.length; i += CHUNK) {
      queued += await this.queueUnreferenced(listing.keys.slice(i, i + CHUNK));
    }
    this.logger.log(
      `storage_cleanup.reconciled listed=${listing.keys.length} queued=${queued}`,
    );
    return { listed: listing.keys.length, queued, storageUnavailable: false };
  }

  /**
   * One statement decides "orphan" for a whole chunk:
   * - `NOT EXISTS … users.photo_key` skips every key a profile points at;
   * - `ON CONFLICT (object_key) DO NOTHING` skips keys that already have a job (any status).
   * Doing it in SQL, not by loading both lists into memory, also closes the gap between "read the
   * references" and "insert the job".
   */
  private async queueUnreferenced(keys: string[]): Promise<number> {
    const rows = await this.jobs.query<{ id: string }[]>(
      `WITH inserted AS (
         INSERT INTO storage_cleanup_jobs (object_key, reason)
         SELECT k, 'orphan_upload'::storage_cleanup_reason FROM unnest($1::varchar[]) AS k
         WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.photo_key = k)
         ON CONFLICT (object_key) DO NOTHING
         RETURNING id
       )
       SELECT id FROM inserted`,
      [keys],
    );
    for (const { id } of rows) {
      this.logger.log(
        `storage_cleanup.queued jobId=${id} reason=orphan_upload`,
      );
    }
    return rows.length;
  }
}
