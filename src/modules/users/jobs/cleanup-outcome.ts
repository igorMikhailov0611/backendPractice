import type { StorageDeleteResult } from '@/core/storage/storage.adapter';

import {
  MAX_CLEANUP_ATTEMPTS,
  StorageCleanupStatus,
} from '../entities/storage-cleanup-job.entity';

/** What to store after one run of a cleanup job. */
export interface CleanupOutcome {
  status: StorageCleanupStatus;
  /** A machine category (CHK_storage_cleanup_jobs_error_code), never a driver message. */
  lastErrorCode: string | null;
}

/**
 * One run → the job's next state (update doc 1.6: "retries a failure up to 5 times with a pause of
 * 1 minute, and treats `not_found` as success"). Pure, so the whole state machine is unit-tested.
 *
 * @param attempts the job's run count INCLUDING this run (the claim already incremented it).
 */
export function cleanupOutcome(
  attempts: number,
  result: StorageDeleteResult['status'],
): CleanupOutcome {
  // "The object is not there any more" either way: S3 answers `deleted` even for a missing key.
  if (result === 'deleted' || result === 'not_found') {
    return { status: StorageCleanupStatus.Succeeded, lastErrorCode: null };
  }
  return {
    status:
      attempts >= MAX_CLEANUP_ATTEMPTS
        ? StorageCleanupStatus.Failed
        : StorageCleanupStatus.Queued,
    lastErrorCode: 'storage_unavailable',
  };
}
