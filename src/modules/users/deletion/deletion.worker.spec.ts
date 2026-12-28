import { Logger } from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';
import type { JobScheduler } from '@/core/jobs/job-scheduler.service';

import { DeletionJobStatus } from '../entities/deletion-job.entity';
import type { DeletionFinalizer } from './deletion-finalizer';
import {
  type ClaimedDeletionJob,
  DELETION_INTERVAL_MS,
  DeletionWorker,
} from './deletion.worker';
import { EraserRegistry } from './eraser-registry';
import type { EraseResult, UserDataEraser } from './user-data-eraser';

const JOB_ID = 'a'.repeat(32);
const USER_ID = '6f1c2d3e-0000-4000-8000-000000000042';

/**
 * The worker's control flow with a mocked repository, erasers and finalizer (deletion doc 1.3.5).
 * The SQL itself (SKIP LOCKED, the lease, the CHECKs) runs against Postgres in users-deletion.e2e-spec.ts.
 */
describe('DeletionWorker', () => {
  const jobs = { query: jest.fn(), update: jest.fn() };
  const finalizer = { finalize: jest.fn() };
  const scheduler = { every: jest.fn() };
  const config = { get: jest.fn().mockReturnValue('300') };
  let logs: string[];
  let erase: jest.Mock<Promise<EraseResult>, [string, string]>;
  let second: jest.Mock<Promise<EraseResult>, [string, string]>;

  const worker = (erasers?: UserDataEraser[]) =>
    new DeletionWorker(
      jobs as never,
      new EraserRegistry(
        erasers ?? [
          { name: 'profile_photo', erase },
          { name: 'login_failures', erase: second },
          // Required too, or the worker refuses to run; these tests only need it to succeed.
          { name: 'transformations', erase: () => Promise.resolve(ok) },
        ],
      ),
      finalizer as unknown as DeletionFinalizer,
      scheduler as unknown as JobScheduler,
      config as unknown as ConfigService,
    );

  /** Routes the worker's two statements by their text: stranded / claim. */
  const db = (claimed: ClaimedDeletionJob[], stranded: object[] = []) =>
    jobs.query.mockImplementation((sql: string) =>
      Promise.resolve(sql.includes('stranded') ? stranded : claimed),
    );
  const claimedJob = (attempts: number): ClaimedDeletionJob => ({
    id: JOB_ID,
    user_id: USER_ID,
    attempts,
  });

  /** The values of the first `jobs.update(where, values)` call. */
  const storedValues = () =>
    (jobs.update.mock.calls as [unknown, Record<string, unknown>][])[0][1];

  const ok: EraseResult = { result: 'succeeded', code: 'ok' };
  const storageDown: EraseResult = {
    result: 'retryable_failure',
    code: 'storage_unavailable',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    erase = jest
      .fn<Promise<EraseResult>, [string, string]>()
      .mockResolvedValue(ok);
    second = jest
      .fn<Promise<EraseResult>, [string, string]>()
      .mockResolvedValue(ok);
    finalizer.finalize.mockResolvedValue('finalized');
    logs = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((m: string) => void logs.push(m));
    }
  });
  afterEach(() => jest.restoreAllMocks());

  it('schedules itself every 15 s', () => {
    worker().onApplicationBootstrap();
    expect(scheduler.every).toHaveBeenCalledWith(
      'deletion-worker',
      DELETION_INTERVAL_MS,
      expect.any(Function),
    );
  });

  it('claims with the configured lease and the 5-run limit', async () => {
    db([]);
    await worker().tick();
    const claim = (jobs.query.mock.calls as [string, unknown[]][]).find(
      ([sql]) => sql.includes('claimed'),
    )!;
    expect(claim[0]).toContain('FOR UPDATE SKIP LOCKED');
    expect(claim[1]).toEqual([5, 5, 300]);
  });

  it('every eraser succeeds → erasers in order with (userId, jobId), then finalize → succeeded', async () => {
    db([claimedJob(1)]);

    const summary = await worker().tick();

    expect(summary).toEqual({
      claimed: 1,
      succeeded: 1,
      retried: 0,
      failed: 0,
    });
    expect(erase).toHaveBeenCalledWith(USER_ID, JOB_ID);
    expect(second).toHaveBeenCalledWith(USER_ID, JOB_ID);
    expect(erase.mock.invocationCallOrder[0]).toBeLessThan(
      second.mock.invocationCallOrder[0],
    );
    expect(finalizer.finalize).toHaveBeenCalledWith(JOB_ID, USER_ID);
    // The final transaction stored the success itself.
    expect(jobs.update).not.toHaveBeenCalled();
  });

  it('a retryable eraser failure 5 times → queued four times (1 min pause), then failed', async () => {
    erase.mockResolvedValue(storageDown);

    for (let attempt = 1; attempt <= 5; attempt++) {
      db([claimedJob(attempt)]);
      jobs.update.mockClear();

      const summary = await worker().tick();

      const [where, values] = jobs.update.mock.calls[0] as [
        Record<string, unknown>,
        Record<string, unknown>,
      ];
      // Only OUR run's row: a job taken over after an expired lease has a higher attempts value.
      expect(where).toEqual({
        id: JOB_ID,
        status: DeletionJobStatus.Running,
        attempts: attempt,
      });
      if (attempt < 5) {
        expect(summary.retried).toBe(1);
        expect(values).toMatchObject({
          status: DeletionJobStatus.Queued,
          leaseUntil: null,
          lastErrorCode: 'storage_unavailable',
        });
        expect((values.nextAttemptAt as () => string)()).toBe(
          "now() + interval '1 minute'",
        );
      } else {
        expect(summary.failed).toBe(1);
        expect(values).toEqual({
          status: DeletionJobStatus.Failed,
          leaseUntil: null,
          nextAttemptAt: null,
          lastErrorCode: 'storage_unavailable',
        });
      }
    }
    // The second eraser never ran, and nothing was finalized.
    expect(second).not.toHaveBeenCalled();
    expect(finalizer.finalize).not.toHaveBeenCalled();
    expect(logs).toContain(
      'deletion_job.failed attempt=5 reason=storage_unavailable',
    );
  });

  it('a permanent failure → failed on the first run', async () => {
    erase.mockResolvedValue({ result: 'permanent_failure', code: 'gone' });
    db([claimedJob(1)]);

    expect((await worker().tick()).failed).toBe(1);
    expect(storedValues()).toMatchObject({
      status: DeletionJobStatus.Failed,
      lastErrorCode: 'gone',
    });
  });

  it('an eraser that throws → retry with eraser_error (never crashes the pass)', async () => {
    erase.mockRejectedValue(new Error('boom'));
    db([claimedJob(1)]);

    expect((await worker().tick()).retried).toBe(1);
    expect(storedValues()).toMatchObject({
      lastErrorCode: 'eraser_error',
    });
  });

  it('the final transaction fails → retryable finalize_failed (doc 1.3.5 step 6)', async () => {
    finalizer.finalize.mockRejectedValue(new Error('deadlock'));
    db([claimedJob(2)]);

    expect((await worker().tick()).retried).toBe(1);
    expect(storedValues()).toMatchObject({
      status: DeletionJobStatus.Queued,
      lastErrorCode: 'finalize_failed',
    });
  });

  it('photo still referenced at finalize → retry photo_present', async () => {
    finalizer.finalize.mockResolvedValue('photo_present');
    db([claimedJob(1)]);

    expect((await worker().tick()).retried).toBe(1);
    expect(storedValues()).toMatchObject({
      lastErrorCode: 'photo_present',
    });
  });

  it('already finalized (a repeat after a lost commit acknowledgement) → succeeded, no write', async () => {
    finalizer.finalize.mockResolvedValue('already_done');
    db([claimedJob(3)]);

    expect((await worker().tick()).succeeded).toBe(1);
    expect(jobs.update).not.toHaveBeenCalled();
  });

  it('the job is no longer ours (lease lost) → nothing is stored', async () => {
    finalizer.finalize.mockResolvedValue('not_running');
    db([claimedJob(1)]);

    expect(await worker().tick()).toEqual({
      claimed: 1,
      succeeded: 0,
      retried: 0,
      failed: 0,
    });
    expect(jobs.update).not.toHaveBeenCalled();
  });

  it('stranded jobs (lease expired after the 5th run) count as failed', async () => {
    db([], [{ id: JOB_ID }]);

    expect((await worker().tick()).failed).toBe(1);
    expect(logs).toContain('deletion_job.failed reason=lease_expired');
  });

  it('a required eraser missing → claims nothing, runs nothing, logs not_ready (doc 1.6)', async () => {
    db([claimedJob(1)]);

    const summary = await worker([{ name: 'profile_photo', erase }]).tick();

    expect(summary).toEqual({
      claimed: 0,
      succeeded: 0,
      retried: 0,
      failed: 0,
    });
    expect(jobs.query).not.toHaveBeenCalled();
    expect(erase).not.toHaveBeenCalled();
    expect(finalizer.finalize).not.toHaveBeenCalled();
    expect(logs).toContain('deletion_worker.not_ready');
  });

  it('logs no job id and no user id', async () => {
    erase.mockResolvedValue(storageDown);
    db([claimedJob(1)]);
    await worker().tick();

    for (const line of logs) {
      expect(line).not.toContain(JOB_ID);
      expect(line).not.toContain(USER_ID);
    }
  });
});
