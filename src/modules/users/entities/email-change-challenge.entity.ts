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
 * Why a challenge can no longer be confirmed (update doc, table `email_change_challenges`).
 * Set together with `consumed_at`, never one without the other (CHK_email_change_challenges_consumed_pair).
 */
export enum EmailChangeConsumedReason {
  /** The right code/link was used; `users.email` now holds `new_email`. → a retry gets 400. */
  Confirmed = 'confirmed',
  /** A newer `POST …/email-change` after the 60 s pause replaced it. → 400. */
  Replaced = 'replaced',
  /** The 5th wrong OTP. → 429. */
  AttemptsExhausted = 'attempts_exhausted',
  /** Someone else took `new_email` first; the unique index picked the winner at confirm. → 409. */
  EmailConflict = 'email_conflict',
  /** An admin changed the email directly with `users@update_any`, so this old message must not undo it. → 409. */
  AdminOverride = 'admin_override',
  /** The user was blocked (or deletion started) before confirming. → 400. */
  UserInactive = 'user_inactive',
}

/**
 * One Self email-change attempt (update doc §1.3.2–1.3.3, plan Phase A "Schema").
 *
 * Same shape as `login_challenges`:
 * - many rows per user over time, at most ONE live row (the partial unique index below);
 * - found by id: `challengeId` in the OTP body, and the first half of the magic-link token
 *   `challengeId.secret`, so there is no index on `secret_hash`;
 * - `expires_at` is NOT stored: it is always `last_sent_at + 10 min` (doc "Normal form": BCNF).
 *
 * Stores `user_id`, never a copy of the current email or name (3NF): the user row is the only
 * source of those.
 */
@Entity({ name: 'email_change_challenges' })
@Index('UQ_email_change_challenges_live_user', ['userId'], {
  unique: true,
  where: `"consumed_at" IS NULL`,
})
@Check('CHK_email_change_challenges_attempts', `"attempts" BETWEEN 0 AND 5`)
@Check(
  'CHK_email_change_challenges_secret_hash',
  `"secret_hash" ~ '^[0-9a-f]{64}$'`,
)
@Check(
  'CHK_email_change_challenges_consumed_pair',
  `("consumed_at" IS NULL) = ("consumed_reason" IS NULL)`,
)
// Same rule as CHK_users_email_normalized: the address that will be written into `users.email`
// must already pass that table's CHECK, or confirm would fail with a 500 instead of a clean answer.
@Check(
  'CHK_email_change_challenges_new_email_normalized',
  `"new_email" = lower(btrim("new_email"))`,
)
export class EmailChangeChallenge {
  /** The `challengeId` the client sees. Random (uuid v4): it cannot be guessed or enumerated. */
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_email_change_challenges',
  })
  id: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  /**
   * CASCADE matches the other challenge tables. In practice user rows are never deleted (deletion
   * anonymizes them and removes the challenges itself), so this only matters for test cleanup.
   */
  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'user_id',
    foreignKeyConstraintName: 'FK_email_change_challenges_user',
  })
  user?: User;

  /** Normalized (trimmed + lowercased) address the email becomes after confirmation. Same length as `users.email`. */
  @Column({ name: 'new_email', type: 'varchar', length: 255 })
  newEmail: string;

  /** Fixed at creation from EMAIL_CHANGE_METHOD; resend keeps the challenge's own method. */
  @Column({
    type: 'enum',
    enum: ChallengeMethod,
    enumName: 'email_change_challenge_method',
  })
  method: ChallengeMethod;

  /** HMAC-SHA256(code or link secret, EMAIL_CHANGE_HMAC_KEY) as hex. Never the secret itself. */
  @Column({ name: 'secret_hash', type: 'char', length: 64 })
  secretHash: string;

  /** Start of the 10-minute TTL and of the 60-second resend pause. Kept on an SMTP failure (doc 1.3.2). */
  @Column({ name: 'last_sent_at', type: 'timestamptz' })
  lastSentAt: Date;

  /** Wrong OTP inputs. The 5th consumes the row with `attempts_exhausted`. Resend resets it to 0. */
  @Column({ type: 'int', default: 0 })
  attempts: number;

  @Column({ name: 'consumed_at', type: 'timestamptz', nullable: true })
  consumedAt: Date | null;

  @Column({
    name: 'consumed_reason',
    type: 'enum',
    enum: EmailChangeConsumedReason,
    enumName: 'email_change_consumed_reason',
    nullable: true,
  })
  consumedReason: EmailChangeConsumedReason | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
