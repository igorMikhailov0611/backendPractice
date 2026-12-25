import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

import { User } from './user.entity';

/**
 * - `queued`:    waiting for the worker (`next_attempt_at` says from when);
 * - `running`:   claimed under a lease (`lease_until`); an expired lease makes it claimable again;
 * - `succeeded`: every eraser succeeded and the row is anonymized. Final and immutable;
 * - `failed`:    a permanent failure or 5 runs used up. The user STAYS `deleting`; an admin `DELETE`
 *                moves the same job back to `queued`.
 */
export enum DeletionJobStatus {
  Queued = 'queued',
  Running = 'running',
  Succeeded = 'succeeded',
  Failed = 'failed',
}

/** Deletion doc 1.1: "the maximum number of automatic runs is 5". */
export const MAX_DELETION_ATTEMPTS = 5;

/** `Idempotency-Key` / `Deletion-Receipt` / `jobId`: 16 random bytes as lowercase hex. */
export const JOB_ID_PATTERN = /^[0-9a-f]{32}$/;

/** `deleted.<32 lowercase hex>@example.invalid` (deletion doc 1.3.6). `.invalid` can never receive mail (RFC 2606). */
export const TOMBSTONE_PATTERN = /^deleted\.[0-9a-f]{32}@example\.invalid$/;

/**
 * One accepted deletion (deletion doc "Model", table `deletion_jobs`). The primary key IS the
 * client's `Idempotency-Key`: a retried request finds the same row instead of creating a second job.
 *
 * `tombstone_email` is chosen once, at acceptance, so every worker retry writes the same address.
 */
@Entity({ name: 'deletion_jobs' })
@Index('IDX_deletion_jobs_claim', ['status', 'nextAttemptAt', 'leaseUntil'])
// One job per user, ever; one tombstone per job. Named, so the migration and the entity agree.
@Index('UQ_deletion_jobs_user', ['userId'], { unique: true })
@Index('UQ_deletion_jobs_tombstone', ['tombstoneEmail'], { unique: true })
@Check('CHK_deletion_jobs_id', `"id" ~ '^[0-9a-f]{32}$'`)
@Check(
  'CHK_deletion_jobs_tombstone',
  String.raw`"tombstone_email" ~ '^deleted\.[0-9a-f]{32}@example\.invalid$'`,
)
@Check(
  'CHK_deletion_jobs_attempts',
  `"attempts" BETWEEN 0 AND ${MAX_DELETION_ATTEMPTS}`,
)
@Check(
  'CHK_deletion_jobs_error_code',
  `"last_error_code" IS NULL OR "last_error_code" ~ '^[a-z][a-z0-9_]{0,63}$'`,
)
// Each status carries exactly its own scheduling columns, so a half-updated row is impossible.
@Check(
  'CHK_deletion_jobs_lease',
  `("status" = 'running') = ("lease_until" IS NOT NULL)`,
)
@Check(
  'CHK_deletion_jobs_next_attempt',
  `("status" = 'queued') = ("next_attempt_at" IS NOT NULL)`,
)
@Check(
  'CHK_deletion_jobs_finished',
  `("status" = 'succeeded') = ("finished_at" IS NOT NULL)`,
)
export class DeletionJob {
  @PrimaryColumn({
    type: 'char',
    length: 32,
    primaryKeyConstraintName: 'PK_deletion_jobs',
  })
  id: string;

  /** One job per user, ever (UQ_deletion_jobs_user). */
  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  /**
   * RESTRICT: the job is the proof the process ran; the user row it points at is never deleted.
   * ManyToOne + the unique index above, not OneToOne: that would add a second, auto-named UNIQUE.
   */
  @ManyToOne(() => User, { onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'user_id',
    foreignKeyConstraintName: 'FK_deletion_jobs_user',
  })
  user?: User;

  @Column({
    type: 'enum',
    enum: DeletionJobStatus,
    enumName: 'deletion_job_status',
    default: DeletionJobStatus.Queued,
  })
  status: DeletionJobStatus;

  @Column({
    name: 'tombstone_email',
    type: 'varchar',
    length: 255,
  })
  tombstoneEmail: string;

  /** Worker runs so far. */
  @Column({ type: 'int', default: 0 })
  attempts: number;

  @Column({ name: 'lease_until', type: 'timestamptz', nullable: true })
  leaseUntil: Date | null;

  @Column({ name: 'next_attempt_at', type: 'timestamptz', nullable: true })
  nextAttemptAt: Date | null;

  /** A machine category such as `storage_unavailable`; never an external error message. */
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

  @Column({ name: 'finished_at', type: 'timestamptz', nullable: true })
  finishedAt: Date | null;
}
