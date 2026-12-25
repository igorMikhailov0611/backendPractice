import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/** Why an object must be deleted (update doc, table `storage_cleanup_jobs`). */
export enum StorageCleanupReason {
  /** `PUT /users/{id}/photo` swapped `photo_key`; the previous object is no longer referenced. */
  PhotoReplaced = 'photo_replaced',
  /** `DELETE /users/{id}/photo` set `photo_key = null`. */
  PhotoCleared = 'photo_cleared',
  /** The hourly reconciler found an object older than 1 h that no profile references (a lost upload). */
  OrphanUpload = 'orphan_upload',
}

/**
 * - `queued`:    waiting for the worker (new, or retrying after a failure);
 * - `succeeded`: storage answered `deleted` or `not_found` (both mean "the object is gone");
 * - `failed`:    5 attempts used up; needs an operator. Final.
 * No `running`: unlike deletion jobs, a cleanup run is one idempotent DELETE, so a crash mid-run is
 * simply retried later and no lease is needed (update doc "Partial failures of storage and mail").
 */
export enum StorageCleanupStatus {
  Queued = 'queued',
  Succeeded = 'succeeded',
  Failed = 'failed',
}

/** Most worker runs per job (update doc 1.6: "retries a failure up to 5 times"). */
export const MAX_CLEANUP_ATTEMPTS = 5;

/**
 * One object that storage must delete after the profile stopped pointing at it (update doc §1.3.4–1.3.5,
 * plan Phase A "Workers"). Written in the SAME transaction as the `photo_key` change, so a committed
 * profile change can never "forget" its old object (the outbox pattern).
 *
 * One row = one object (doc "Normal form", 1NF): no list of keys, no copy of `users.photo_key`.
 * `object_key` is internal: never in a response, and logs name the job `id` instead of the key.
 */
@Entity({ name: 'storage_cleanup_jobs' })
// The worker's only query: "queued AND due, oldest first". A partial index holds just the queued rows,
// so it stays small however many succeeded jobs pile up (the plan's `(status, next_attempt_at)`
// narrowed to the one status the worker reads).
@Index('IDX_storage_cleanup_jobs_due', ['nextAttemptAt'], {
  where: `"status" = 'queued'`,
})
@Check(
  'CHK_storage_cleanup_jobs_attempts',
  `"attempts" BETWEEN 0 AND ${MAX_CLEANUP_ATTEMPTS}`,
)
// A machine category such as `storage_unavailable`, never a driver message: those can contain the
// bucket, the key or a URL (doc: "without a URL, access keys, or the response body").
@Check(
  'CHK_storage_cleanup_jobs_error_code',
  `"last_error_code" IS NULL OR "last_error_code" ~ '^[a-z][a-z0-9_]{0,63}$'`,
)
// queued ⇔ has a due date. A queued row with NULL would never match the worker's
// `next_attempt_at <= now()` and leak its object forever; a finished row keeps no stale date.
// "Is it due yet?" stays in the worker's query: a CHECK must not call now() (it is evaluated
// only on write, so the answer would silently go stale).
@Check(
  'CHK_storage_cleanup_jobs_next_attempt',
  `("status" = 'queued') = ("next_attempt_at" IS NOT NULL)`,
)
export class StorageCleanupJob {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_storage_cleanup_jobs',
  })
  id: string;

  /**
   * UNIQUE: one key appears at most once (doc), so the reconciler and a photo swap can't queue the
   * same object twice; the second insert uses ON CONFLICT DO NOTHING. Same length as `users.photo_key`.
   */
  @Column({ name: 'object_key', type: 'varchar', length: 512 })
  @Index('UQ_storage_cleanup_jobs_object_key', { unique: true })
  objectKey: string;

  @Column({
    type: 'enum',
    enum: StorageCleanupReason,
    enumName: 'storage_cleanup_reason',
  })
  reason: StorageCleanupReason;

  @Column({
    type: 'enum',
    enum: StorageCleanupStatus,
    enumName: 'storage_cleanup_status',
    default: StorageCleanupStatus.Queued,
  })
  status: StorageCleanupStatus;

  @Column({ type: 'int', default: 0 })
  attempts: number;

  /**
   * When the worker may try next. `now()` at creation (doc), `now() + 1 min` after a failure.
   * NULL exactly when the job is finished (`CHK_storage_cleanup_jobs_next_attempt`).
   */
  @Column({
    name: 'next_attempt_at',
    type: 'timestamptz',
    nullable: true,
    default: () => 'now()',
  })
  nextAttemptAt: Date | null;

  @Column({
    name: 'last_error_code',
    type: 'varchar',
    length: 64,
    nullable: true,
  })
  lastErrorCode: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
