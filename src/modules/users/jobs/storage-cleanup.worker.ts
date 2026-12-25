import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { JobScheduler } from '@/core/jobs/job-scheduler.service';
import { StorageAdapter } from '@/core/storage/storage.adapter';

import {
  MAX_CLEANUP_ATTEMPTS,
  StorageCleanupJob,
  StorageCleanupStatus,
} from '../entities/storage-cleanup-job.entity';
import { cleanupOutcome } from './cleanup-outcome';

/** How often the worker looks for due jobs. Small against the 1-minute retry pause. */
export const CLEANUP_INTERVAL_MS = 15_000;
/** Jobs per pass: bounds one pass's duration; the rest waits for the next pass. */
export const CLEANUP_BATCH_SIZE = 20;

interface ClaimedJob {
  id: string;
  object_key: string;
  attempts: number;
}

export interface CleanupTickSummary {
  claimed: number;
  succeeded: number;
  retried: number;
  failed: number;
}

/**
 * Deletes objects queued in `storage_cleanup_jobs` (update doc 1.6, plan "Workers").
 *
 * One pass:
 *   1. jobs a crash left queued after their 5th run → `failed`;
 *   2. CLAIM due jobs in one statement: `attempts + 1`, `next_attempt_at = now() + 1 min`,
 *      `FOR UPDATE SKIP LOCKED` so parallel workers never take the same row;
 *   3. per job, with NO transaction open: safety check, `storage.delete`, store the outcome.
 *
 * The claim doubles as the retry schedule ("lease by schedule"): a run that crashes after the claim is
 * simply due again a minute later. That is safe without a lease column because a delete is idempotent
 * (`not_found` = success), and it keeps network I/O out of every DB transaction.
 */
@Injectable()
export class StorageCleanupWorker implements OnApplicationBootstrap {
  private readonly logger = new Logger(StorageCleanupWorker.name);

  constructor(
    @InjectRepository(StorageCleanupJob)
    private readonly jobs: Repository<StorageCleanupJob>,
    private readonly storage: StorageAdapter,
    private readonly scheduler: JobScheduler,
  ) {}

  onApplicationBootstrap(): void {
    this.scheduler.every('storage-cleanup', CLEANUP_INTERVAL_MS, () =>
      this.tick(),
    );
  }

  /** One pass. Public so tests drive the worker deterministically (JOBS_ENABLED=false in e2e). */
  async tick(): Promise<CleanupTickSummary> {
    const summary: CleanupTickSummary = {
      claimed: 0,
      succeeded: 0,
      retried: 0,
      failed: await this.failStranded(),
    };

    const claimed = await this.claim();
    summary.claimed = claimed.length;
    for (const job of claimed) {
      const status = await this.process(job);
      if (status === StorageCleanupStatus.Succeeded) summary.succeeded++;
      else if (status === StorageCleanupStatus.Failed) summary.failed++;
      else summary.retried++;
    }
    return summary;
  }

  /**
   * A CTE (`WITH … RETURNING`) instead of a bare `UPDATE … RETURNING`: TypeORM returns
   * `[rows, count]` for a top-level UPDATE but plain rows for a SELECT, and a CTE is a SELECT.
   * `attempts < 5` keeps the CHECK (`attempts BETWEEN 0 AND 5`) from ever being hit by the +1.
   */
  private claim(): Promise<ClaimedJob[]> {
    return this.jobs.query(
      `WITH due AS (
         SELECT id FROM storage_cleanup_jobs
         WHERE status = 'queued' AND next_attempt_at <= now() AND attempts < $1
         ORDER BY next_attempt_at
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       ), claimed AS (
         UPDATE storage_cleanup_jobs j
         SET attempts = j.attempts + 1,
             next_attempt_at = now() + interval '1 minute',
             updated_at = now()
         FROM due WHERE j.id = due.id
         RETURNING j.id, j.object_key, j.attempts
       )
       SELECT * FROM claimed`,
      [MAX_CLEANUP_ATTEMPTS, CLEANUP_BATCH_SIZE],
    );
  }

  /** Queued, due, and already run 5 times: the process died after the last claim. */
  private async failStranded(): Promise<number> {
    const rows = await this.jobs.query<{ id: string }[]>(
      `WITH stranded AS (
         UPDATE storage_cleanup_jobs
         SET status = 'failed', next_attempt_at = NULL,
             last_error_code = 'attempts_exhausted', updated_at = now()
         WHERE status = 'queued' AND next_attempt_at <= now() AND attempts >= $1
         RETURNING id
       )
       SELECT id FROM stranded`,
      [MAX_CLEANUP_ATTEMPTS],
    );
    for (const { id } of rows) {
      this.logger.warn(
        `storage_cleanup.failed jobId=${id} reason=attempts_exhausted`,
      );
    }
    return rows.length;
  }

  private async process(job: ClaimedJob): Promise<StorageCleanupStatus> {
    // Safety net: never delete an object a profile still points at. Keys are random and never reused,
    // so this means a bug; the job fails loudly instead of breaking someone's photo.
    if (await this.isReferenced(job.object_key)) {
      await this.store(job.id, StorageCleanupStatus.Failed, 'still_referenced');
      this.logger.warn(
        `storage_cleanup.failed jobId=${job.id} reason=still_referenced`,
      );
      return StorageCleanupStatus.Failed;
    }

    const result = await this.storage.delete(job.object_key);
    const outcome = cleanupOutcome(job.attempts, result.status);
    await this.store(job.id, outcome.status, outcome.lastErrorCode);

    // The job id, never the object key (doc 1.5: "the ordinary log replaces the key with the job id").
    if (outcome.status === StorageCleanupStatus.Succeeded) {
      this.logger.log(
        `storage_cleanup.succeeded jobId=${job.id} attempt=${job.attempts} result=${result.status}`,
      );
    } else if (outcome.status === StorageCleanupStatus.Failed) {
      this.logger.warn(
        `storage_cleanup.failed jobId=${job.id} attempt=${job.attempts} reason=${outcome.lastErrorCode}`,
      );
    } else {
      this.logger.warn(
        `storage_cleanup.retry jobId=${job.id} attempt=${job.attempts} reason=${outcome.lastErrorCode}`,
      );
    }
    return outcome.status;
  }

  private async isReferenced(objectKey: string): Promise<boolean> {
    // `users.photo_key` is UNIQUE, so this is an index lookup.
    const rows = await this.jobs.query<unknown[]>(
      'SELECT 1 FROM users WHERE photo_key = $1 LIMIT 1',
      [objectKey],
    );
    return rows.length > 0;
  }

  /**
   * A retry keeps the `next_attempt_at` the claim set (now + 1 min); a finished job clears it
   * (CHK_storage_cleanup_jobs_next_attempt: queued ⇔ has a due date).
   */
  private async store(
    id: string,
    status: StorageCleanupStatus,
    lastErrorCode: string | null,
  ): Promise<void> {
    await this.jobs.update(
      { id },
      status === StorageCleanupStatus.Queued
        ? { status, lastErrorCode }
        : { status, lastErrorCode, nextAttemptAt: null },
    );
  }
}
