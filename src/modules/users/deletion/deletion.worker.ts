import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { JobScheduler } from '@/core/jobs/job-scheduler.service';

import {
  DeletionJob,
  DeletionJobStatus,
  MAX_DELETION_ATTEMPTS,
} from '../entities/deletion-job.entity';
import { DeletionFinalizer } from './deletion-finalizer';
import { EraserRegistry } from './eraser-registry';
import type { EraseResult } from './user-data-eraser';

/** How often the worker looks for due jobs. Small against the 1-minute retry pause. */
export const DELETION_INTERVAL_MS = 15_000;
/** Jobs per pass: bounds one pass's duration (each runs every eraser + one transaction). */
export const DELETION_BATCH_SIZE = 5;

export interface ClaimedDeletionJob {
  id: string;
  user_id: string;
  /** Already incremented by the claim: 1 on the first run. */
  attempts: number;
}

export interface DeletionTickSummary {
  claimed: number;
  succeeded: number;
  retried: number;
  failed: number;
}

/** What one run decided, before it is stored. */
type RunOutcome =
  | { status: DeletionJobStatus.Succeeded }
  | {
      status: DeletionJobStatus.Queued | DeletionJobStatus.Failed;
      code: string;
    }
  | { status: null }; // the job is no longer ours: store nothing

/**
 * Processes `deletion_jobs` (deletion doc 1.3.5, plan "Eraser contract & worker").
 *
 * One pass:
 *   1. running jobs whose lease expired after their 5th run (the process died mid-run) → `failed`;
 *   2. CLAIM in one statement (`FOR UPDATE SKIP LOCKED`): `queued` and due, or `running` with an
 *      expired lease → `running`, lease = now + DELETION_WORKER_LEASE_SECONDS, `attempts + 1`;
 *   3. per job, with NO transaction open: every eraser in order, then the final transaction;
 *   4. store the outcome: success; retryable and attempts < 5 → `queued` in 1 minute; else `failed`.
 *
 * Unlike storage cleanup, a deletion run spans several erasers and a final transaction, so it holds an
 * explicit LEASE: a run that dies keeps the job until the lease expires, then any instance takes over.
 * Every eraser is idempotent, so running one twice is safe. The user stays `deleting` throughout, also
 * when the job ends `failed` (doc 1.4: no automatic rollback).
 */
@Injectable()
export class DeletionWorker implements OnApplicationBootstrap {
  private readonly logger = new Logger(DeletionWorker.name);

  constructor(
    @InjectRepository(DeletionJob)
    private readonly jobs: Repository<DeletionJob>,
    private readonly registry: EraserRegistry,
    private readonly finalizer: DeletionFinalizer,
    private readonly scheduler: JobScheduler,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    this.scheduler.every('deletion-worker', DELETION_INTERVAL_MS, () =>
      this.tick(),
    );
  }

  /** One pass. Public so tests drive the worker deterministically (JOBS_ENABLED=false in e2e). */
  async tick(): Promise<DeletionTickSummary> {
    // Doc 1.6 / 1.3.5: never run with a required eraser missing. Its data would survive while the
    // final transaction marks the user `deleted`. Claim nothing; the jobs wait, readiness is down.
    if (!this.registry.ready) {
      this.logger.error('deletion_worker.not_ready');
      return { claimed: 0, succeeded: 0, retried: 0, failed: 0 };
    }
    const summary: DeletionTickSummary = {
      claimed: 0,
      succeeded: 0,
      retried: 0,
      failed: await this.failStranded(),
    };

    const claimed = await this.claim();
    summary.claimed = claimed.length;
    for (const job of claimed) {
      const status = await this.process(job);
      if (status === DeletionJobStatus.Succeeded) summary.succeeded++;
      else if (status === DeletionJobStatus.Failed) summary.failed++;
      else if (status === DeletionJobStatus.Queued) summary.retried++;
    }
    return summary;
  }

  /**
   * A CTE instead of a bare `UPDATE … RETURNING`: TypeORM returns `[rows, count]` for an UPDATE but
   * plain rows for a SELECT. `attempts < 5` keeps the +1 inside CHK_deletion_jobs_attempts.
   * `next_attempt_at = NULL` with `running`: CHK_deletion_jobs_next_attempt (queued ⇔ has a due date).
   */
  private claim(): Promise<ClaimedDeletionJob[]> {
    const leaseSeconds = Number(
      this.config.get('DELETION_WORKER_LEASE_SECONDS'),
    );
    return this.jobs.query(
      `WITH due AS (
         SELECT id FROM deletion_jobs
         WHERE attempts < $1
           AND ((status = 'queued' AND next_attempt_at <= now())
             OR (status = 'running' AND lease_until < now()))
         ORDER BY created_at
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       ), claimed AS (
         UPDATE deletion_jobs j
         SET status = 'running',
             lease_until = now() + make_interval(secs => $3),
             next_attempt_at = NULL,
             attempts = j.attempts + 1,
             updated_at = now()
         FROM due WHERE j.id = due.id
         RETURNING j.id, j.user_id, j.attempts
       )
       SELECT * FROM claimed`,
      [MAX_DELETION_ATTEMPTS, DELETION_BATCH_SIZE, leaseSeconds],
    );
  }

  /** `running`, lease expired, 5 runs used: the process died during the last allowed run. */
  private async failStranded(): Promise<number> {
    const rows = await this.jobs.query<{ id: string }[]>(
      `WITH stranded AS (
         UPDATE deletion_jobs
         SET status = 'failed', lease_until = NULL, next_attempt_at = NULL,
             last_error_code = 'lease_expired', updated_at = now()
         WHERE status = 'running' AND lease_until < now() AND attempts >= $1
         RETURNING id
       )
       SELECT id FROM stranded`,
      [MAX_DELETION_ATTEMPTS],
    );
    for (let i = 0; i < rows.length; i++) {
      this.logger.warn('deletion_job.failed reason=lease_expired');
    }
    return rows.length;
  }

  private async process(
    job: ClaimedDeletionJob,
  ): Promise<DeletionJobStatus | null> {
    // No job id, no user id (doc 1.5): the attempt number is enough to follow a job's progress.
    this.logger.log(`deletion_job.claimed attempt=${job.attempts}`);

    const outcome = await this.run(job);
    if (outcome.status === null) {
      this.logger.warn('deletion_job.lost_lease');
      return null;
    }
    await this.store(job, outcome);

    switch (outcome.status) {
      case DeletionJobStatus.Succeeded:
        this.logger.log(`deletion_job.succeeded attempt=${job.attempts}`);
        break;
      case DeletionJobStatus.Queued:
        this.logger.warn(
          `deletion_job.retry attempt=${job.attempts} reason=${outcome.code}`,
        );
        break;
      case DeletionJobStatus.Failed:
        this.logger.warn(
          `deletion_job.failed attempt=${job.attempts} reason=${outcome.code}`,
        );
        break;
    }
    return outcome.status;
  }

  /**
   * Erasers in order; the first one that does not succeed ends the run (the retry runs them all again,
   * which idempotency makes safe). Then the final transaction (doc 1.3.6); its failure counts as a
   * retryable failure with the same limit and pause (doc 1.3.5 step 6).
   */
  private async run(job: ClaimedDeletionJob): Promise<RunOutcome> {
    for (const eraser of this.registry.erasers) {
      const result = await this.safeErase(
        (userId, jobId) => eraser.erase(userId, jobId),
        job,
      );
      if (result.result !== 'succeeded') {
        return this.failure(job, result);
      }
    }

    let finalized: Awaited<ReturnType<DeletionFinalizer['finalize']>>;
    try {
      finalized = await this.finalizer.finalize(job.id, job.user_id);
    } catch (error) {
      // The error name only: a driver message can carry SQL parameters (the tombstone, the id).
      this.logger.warn(
        `deletion_job.finalize_error error=${(error as Error)?.name ?? 'unknown'}`,
      );
      return this.failure(job, {
        result: 'retryable_failure',
        code: 'finalize_failed',
      });
    }

    switch (finalized) {
      case 'finalized':
      case 'already_done':
        return { status: DeletionJobStatus.Succeeded };
      case 'photo_present':
        return this.failure(job, {
          result: 'retryable_failure',
          code: 'photo_present',
        });
      case 'not_running':
        return { status: null };
    }
  }

  /** An eraser that throws instead of returning is a bug in that eraser; still just a retry. */
  private async safeErase(
    erase: (userId: string, jobId: string) => Promise<EraseResult>,
    job: ClaimedDeletionJob,
  ): Promise<EraseResult> {
    try {
      return await erase(job.user_id, job.id);
    } catch {
      return { result: 'retryable_failure', code: 'eraser_error' };
    }
  }

  private failure(job: ClaimedDeletionJob, result: EraseResult): RunOutcome {
    const retry =
      result.result === 'retryable_failure' &&
      job.attempts < MAX_DELETION_ATTEMPTS;
    return {
      status: retry ? DeletionJobStatus.Queued : DeletionJobStatus.Failed,
      code: result.code,
    };
  }

  /**
   * Conditional on `running` + this run's `attempts`: if our lease expired and another run took the
   * job over (attempts + 1), our late result must not overwrite theirs. A success was already stored
   * by the final transaction, so only failures are written here.
   */
  private async store(
    job: ClaimedDeletionJob,
    outcome: RunOutcome,
  ): Promise<void> {
    if (
      outcome.status !== DeletionJobStatus.Queued &&
      outcome.status !== DeletionJobStatus.Failed
    ) {
      return;
    }
    const mine = {
      id: job.id,
      status: DeletionJobStatus.Running,
      attempts: job.attempts,
    };
    await this.jobs.update(
      mine,
      outcome.status === DeletionJobStatus.Queued
        ? {
            status: DeletionJobStatus.Queued,
            leaseUntil: null,
            nextAttemptAt: () => "now() + interval '1 minute'",
            lastErrorCode: outcome.code,
          }
        : {
            status: DeletionJobStatus.Failed,
            leaseUntil: null,
            nextAttemptAt: null,
            lastErrorCode: outcome.code,
          },
    );
  }
}
