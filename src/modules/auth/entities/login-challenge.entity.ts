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

import { User } from '@/modules/users/entities/user.entity';

import { ChallengeMethod } from './registration-challenge.entity';

/**
 * Why an attempt can no longer be confirmed (mentor's auth doc, table `login_challenges`).
 * Set together with `consumed_at`, never one without the other (see the CHECK below).
 */
export enum LoginChallengeConsumedReason {
  /** The right code/link was used and a session was issued. */
  Confirmed = 'confirmed',
  /** A newer login for the same user started a new attempt. */
  Replaced = 'replaced',
  /** 5 wrong codes. Final: resend is refused (429), the password is required again. */
  AttemptsExhausted = 'attempts_exhausted',
  /** The user stopped being `active` before confirming. */
  UserInactive = 'user_inactive',
}

/**
 * One email step of a login (mentor's auth doc §1.3.1–1.3.2, plan A5).
 *
 * Differences from `registration_challenges`:
 * - many rows per user over time (a new login inserts a row and marks the old one `replaced`),
 *   but at most ONE live row: the partial unique index below;
 * - `consumed_reason` says why a row is dead, so confirm/resend can answer 429 vs 400;
 * - `last_sent_at` is NOT NULL: on an SMTP failure the attempt is kept as if sent
 *   (the 503 carries `attemptId`, a retry goes through resend after the cooldown).
 *
 * `expires_at` is not stored: it is always `last_sent_at + 10 min` (BCNF, as in registration).
 * No index on `secret_hash`: rows are always found by id (`attemptId`, also the first half of
 * the magic-link token `attemptId.secret`).
 */
@Entity({ name: 'login_challenges' })
@Index('UQ_login_challenges_live_user', ['userId'], {
  unique: true,
  where: `"consumed_at" IS NULL`,
})
@Check('CHK_login_challenges_attempts', `"attempts" BETWEEN 0 AND 5`)
@Check('CHK_login_challenges_secret_hash', `"secret_hash" ~ '^[0-9a-f]{64}$'`)
@Check(
  'CHK_login_challenges_consumed_pair',
  `("consumed_at" IS NULL) = ("consumed_reason" IS NULL)`,
)
export class LoginChallenge {
  /** The `attemptId` the client sees. Random (uuid v4), so it can't be guessed or enumerated. */
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  /** Many attempts per user over time; deleting the user deletes them. */
  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user?: User;

  /** Fixed at creation from LOGIN_EMAIL_CONFIRMATION_METHOD; resend keeps the attempt's own method. */
  @Column({
    type: 'enum',
    enum: ChallengeMethod,
    enumName: 'login_challenge_method',
  })
  method: ChallengeMethod;

  /** HMAC-SHA256(code or link secret, LOGIN_CHALLENGE_HMAC_KEY) as hex. Never the secret itself. */
  @Column({ name: 'secret_hash', type: 'char', length: 64 })
  secretHash: string;

  @Column({ name: 'last_sent_at', type: 'timestamptz' })
  lastSentAt: Date;

  /** Wrong OTP inputs. At 5 the row is consumed with `attempts_exhausted`. Resend resets it to 0. */
  @Column({ type: 'int', default: 0 })
  attempts: number;

  @Column({ name: 'consumed_at', type: 'timestamptz', nullable: true })
  consumedAt: Date | null;

  @Column({
    name: 'consumed_reason',
    type: 'enum',
    enum: LoginChallengeConsumedReason,
    enumName: 'login_challenge_consumed_reason',
    nullable: true,
  })
  consumedReason: LoginChallengeConsumedReason | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
