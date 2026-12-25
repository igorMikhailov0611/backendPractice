import { Logger } from '@nestjs/common';

import type { JobScheduler } from '@/core/jobs/job-scheduler.service';
import type { StorageAdapter } from '@/core/storage/storage.adapter';

import { StorageCleanupStatus } from '../entities/storage-cleanup-job.entity';
import {
  ORPHAN_INTERVAL_MS,
  OrphanUploadReconciler,
} from './orphan-upload.reconciler';
import {
  CLEANUP_INTERVAL_MS,
  StorageCleanupWorker,
} from './storage-cleanup.worker';

/**
 * Both workers with a mocked repository and storage: the control flow and what they store. The SQL
 * itself (SKIP LOCKED, the CHECKs, ON CONFLICT) runs against real Postgres in storage-cleanup.e2e-spec.ts.
 */
describe('background workers', () => {
  let logs: string[];
  const storage = { delete: jest.fn(), listOlderThan: jest.fn() };
  const scheduler = { every: jest.fn() };
  const jobs = { query: jest.fn(), update: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    logs = [];
    for (const level of ['log', 'warn'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((m: string) => void logs.push(m));
    }
  });
  afterEach(() => jest.restoreAllMocks());

  describe('StorageCleanupWorker', () => {
    const worker = () =>
      new StorageCleanupWorker(
        jobs as never,
        storage as unknown as StorageAdapter,
        scheduler as unknown as JobScheduler,
      );
    /** Routes the worker's SQL: stranded / claim / reference check, by statement text. */
    const db = (
      claimed: object[],
      referenced = false,
      stranded: object[] = [],
    ) =>
      jobs.query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql.includes('stranded')
            ? stranded
            : sql.includes('claimed')
              ? claimed
              : referenced
                ? [{}]
                : [],
        ),
      );
    const job = (attempts = 1) => ({
      id: 'j1',
      object_key: 'photos/k.webp',
      attempts,
    });

    it('schedules itself on bootstrap', () => {
      worker().onApplicationBootstrap();

      expect(scheduler.every).toHaveBeenCalledWith(
        'storage-cleanup',
        CLEANUP_INTERVAL_MS,
        expect.any(Function),
      );
    });

    it('deleted → succeeded, next_attempt_at cleared; the log names the job, not the key', async () => {
      db([job()]);
      storage.delete.mockResolvedValue({ status: 'deleted' });

      expect(await worker().tick()).toEqual({
        claimed: 1,
        succeeded: 1,
        retried: 0,
        failed: 0,
      });
      expect(jobs.update).toHaveBeenCalledWith(
        { id: 'j1' },
        {
          status: StorageCleanupStatus.Succeeded,
          lastErrorCode: null,
          nextAttemptAt: null,
        },
      );
      expect(logs.join()).not.toContain('photos/k.webp');
    });

    it('unavailable on run 2 → stays queued, keeps the claim’s next_attempt_at', async () => {
      db([job(2)]);
      storage.delete.mockResolvedValue({ status: 'unavailable' });

      expect((await worker().tick()).retried).toBe(1);
      expect(jobs.update).toHaveBeenCalledWith(
        { id: 'j1' },
        {
          status: StorageCleanupStatus.Queued,
          lastErrorCode: 'storage_unavailable',
        },
      );
    });

    it('unavailable on run 5 → failed', async () => {
      db([job(5)]);
      storage.delete.mockResolvedValue({ status: 'unavailable' });

      expect((await worker().tick()).failed).toBe(1);
    });

    it('a still-referenced key → failed without calling storage', async () => {
      db([job()], true);

      expect((await worker().tick()).failed).toBe(1);
      expect(storage.delete).not.toHaveBeenCalled();
      expect(jobs.update).toHaveBeenCalledWith(
        { id: 'j1' },
        expect.objectContaining({ lastErrorCode: 'still_referenced' }),
      );
    });

    it('stranded jobs are counted as failed and logged', async () => {
      db([], false, [{ id: 's1' }]);

      expect(await worker().tick()).toEqual({
        claimed: 0,
        succeeded: 0,
        retried: 0,
        failed: 1,
      });
      expect(logs).toContain(
        'storage_cleanup.failed jobId=s1 reason=attempts_exhausted',
      );
    });
  });

  describe('OrphanUploadReconciler', () => {
    const reconciler = () =>
      new OrphanUploadReconciler(
        jobs as never,
        storage as unknown as StorageAdapter,
        scheduler as unknown as JobScheduler,
      );

    it('schedules itself hourly on bootstrap', () => {
      reconciler().onApplicationBootstrap();

      expect(scheduler.every).toHaveBeenCalledWith(
        'orphan-upload-reconciler',
        ORPHAN_INTERVAL_MS,
        expect.any(Function),
      );
    });

    it('lists photos/ older than 1 h and queues the keys in chunks of 500', async () => {
      const now = new Date('2026-12-25T12:00:00Z');
      const keys = Array.from({ length: 501 }, (_, i) => `photos/${i}.webp`);
      storage.listOlderThan.mockResolvedValue({ status: 'listed', keys });
      jobs.query.mockResolvedValueOnce([{ id: 'a' }]).mockResolvedValueOnce([]);

      const summary = await reconciler().tick(now);

      expect(storage.listOlderThan).toHaveBeenCalledWith(
        'photos/',
        new Date('2026-12-25T11:00:00Z'),
      );
      expect(jobs.query).toHaveBeenCalledTimes(2);
      expect(
        (jobs.query.mock.calls[0] as [string, string[][]])[1][0],
      ).toHaveLength(500);
      expect(summary).toEqual({
        listed: 501,
        queued: 1,
        storageUnavailable: false,
      });
    });

    it('nothing listed → no query', async () => {
      storage.listOlderThan.mockResolvedValue({ status: 'listed', keys: [] });

      expect((await reconciler().tick()).queued).toBe(0);
      expect(jobs.query).not.toHaveBeenCalled();
    });

    it('storage unavailable → reported, nothing queued', async () => {
      storage.listOlderThan.mockResolvedValue({ status: 'unavailable' });

      expect(await reconciler().tick()).toEqual({
        listed: 0,
        queued: 0,
        storageUnavailable: true,
      });
    });
  });
});
