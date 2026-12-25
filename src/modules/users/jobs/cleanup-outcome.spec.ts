import { StorageCleanupStatus } from '../entities/storage-cleanup-job.entity';
import { cleanupOutcome } from './cleanup-outcome';

describe('cleanupOutcome', () => {
  it.each(['deleted', 'not_found'] as const)(
    '%s → succeeded, error cleared (a retry after a lost answer is safe)',
    (result) => {
      expect(cleanupOutcome(3, result)).toEqual({
        status: StorageCleanupStatus.Succeeded,
        lastErrorCode: null,
      });
    },
  );

  it.each([1, 2, 3, 4])(
    'unavailable on run %i → stays queued for a retry',
    (attempts) => {
      expect(cleanupOutcome(attempts, 'unavailable')).toEqual({
        status: StorageCleanupStatus.Queued,
        lastErrorCode: 'storage_unavailable',
      });
    },
  );

  it('unavailable on the 5th run → failed (final, needs an operator)', () => {
    expect(cleanupOutcome(5, 'unavailable')).toEqual({
      status: StorageCleanupStatus.Failed,
      lastErrorCode: 'storage_unavailable',
    });
  });

  it('a success on the 5th run still succeeds', () => {
    expect(cleanupOutcome(5, 'deleted').status).toBe(
      StorageCleanupStatus.Succeeded,
    );
  });
});
