import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { ChallengeMethod } from '@/modules/auth/entities/registration-challenge.entity';

import { User } from './user.entity';

/**
 * Why a deletion challenge can no longer be confirmed (deletion doc, table `deletion_challenges`).
 * Set together with `consumed_at` (CHK_deletion_challenges_consumed_pair).
 */
export enum DeletionConsumedReason {
  /** The right code/link created the job. → a retry gets 400 (the idempotent repeat goes by `jobId`). */
  Confirmed = 'confirmed',
  /** A newer `POST …/deletion-challenge` after the 60 s pause replaced it. → 400. */
  Replaced = 'replaced',
  /** The 5th wrong OTP. → 429. */
  AttemptsExhausted = 'attempts_exhausted',
  /** A deletion job already existed for the user (e.g. an admin started one). → 202 with that job / 409 on resend. */
  JobExists = 'job_exists',
  /** The user stopped being `active` before confirming (blocked, or deletion accepted elsewhere). → 400. */
  UserInactive = 'user_inactive',
}

/**
 * One Self deletion confirmation (deletion doc 1.3.1–1.3.2). Same shape as `email_change_challenges`
 * without `new_email`: the message goes to the CURRENT address, read from `users` at send time (3NF).
 */
@Entity({ name: 'deletion_challenges' })
@Index('UQ_deletion_challenges_live_user', ['userId'], {
  unique: true,
  where: `"consumed_at" IS NULL`,
})
@Check('CHK_deletion_challenges_attempts', `"attempts" BETWEEN 0 AND 5`)
@Check(
  'CHK_deletion_challenges_secret_hash',
  `"secret_hash" ~ '^[0-9a-f]{64}$'`,
)
@Check(
  'CHK_deletion_challenges_consumed_pair',
  `("consumed_at" IS NULL) = ("consumed_reason" IS NULL)`,
)
export class DeletionChallenge {
  /** The `challengeId` the client sees. Random uuid v4. */
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_deletion_challenges',
  })
  id: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  /** CASCADE like the other challenge tables; the final anonymization deletes these rows itself. */
  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'user_id',
    foreignKeyConstraintName: 'FK_deletion_challenges_user',
  })
  user?: User;

  /** Fixed at creation from DELETION_CONFIRMATION_METHOD; resend keeps the challenge's own method. */
  @Column({
    type: 'enum',
    enum: ChallengeMethod,
    enumName: 'deletion_challenge_method',
  })
  method: ChallengeMethod;

  /** HMAC-SHA256(secret, DELETION_CHALLENGE_HMAC_KEY) as hex. */
  @Column({ name: 'secret_hash', type: 'char', length: 64 })
  secretHash: string;

  /** Start of the 10-minute TTL and the 60-second resend pause. */
  @Column({ name: 'last_sent_at', type: 'timestamptz' })
  lastSentAt: Date;

  @Column({ type: 'int', default: 0 })
  attempts: number;

  @Column({ name: 'consumed_at', type: 'timestamptz', nullable: true })
  consumedAt: Date | null;

  @Column({
    name: 'consumed_reason',
    type: 'enum',
    enum: DeletionConsumedReason,
    enumName: 'deletion_consumed_reason',
    nullable: true,
  })
  consumedReason: DeletionConsumedReason | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
