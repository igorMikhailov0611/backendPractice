import { ChallengeMethod } from '@/modules/auth/entities/registration-challenge.entity';
import {
  CHALLENGE_TTL_SECONDS,
  MAX_OTP_ATTEMPTS,
} from '@/modules/auth/registration.constants';
import { DeletionConsumedReason } from '@/modules/users/entities/deletion-challenge.entity';
import { EmailChangeConsumedReason } from '@/modules/users/entities/email-change-challenge.entity';
import { UserStatus } from '@/modules/users/entities/user.entity';

/**
 * What a confirm request on a users-module challenge (email change now, deletion later) should do,
 * once the user row and the challenge row are locked and re-read (update doc §1.3.3 steps 3–7).
 *
 * - `not_found`     → 400 (no row, another user's row, or the other method)
 * - `exhausted`     → 429 (five OTP entries already used)
 * - `consumed`      → the reason's status from the feature's `ConsumedStatusMap` (400 / 409 / 429)
 * - `expired`       → 400, attempts UNCHANGED
 * - `user_inactive` → consume as `user_inactive`, commit, 401 invalid_session
 * - `mismatch`      → OTP: attempts++; `exhaustsNow` = this was the 5th entry → also consume as
 *                     `attempts_exhausted` in the same UPDATE, still 400. Magic link: 400, no counter
 * - `match`         → the feature's write (email UPDATE in a savepoint, deletion job…)
 */
export type ChallengeOutcome<R extends string> =
  | { kind: 'not_found' }
  | { kind: 'exhausted' }
  | { kind: 'consumed'; reason: R }
  | { kind: 'expired' }
  | { kind: 'user_inactive' }
  | { kind: 'mismatch'; exhaustsNow: boolean }
  | { kind: 'match' };

/** The columns every users-module challenge table shares. `R` is that table's consumed-reason enum. */
export interface ChallengeRow<R extends string> {
  userId: string;
  method: ChallengeMethod;
  attempts: number;
  consumedAt: Date | null;
  consumedReason: R | null;
  lastSentAt: Date;
}

/** Everything the decision needs, already loaded under lock. No DB access, no clock: easy to test. */
export interface ChallengeFacts<R extends string> {
  /** Re-read under `FOR UPDATE`. null = no such id. */
  challenge: ChallengeRow<R> | null;
  /** `sub` of the access token. The route already checked `userId === actorUserId` (Self only). */
  actorUserId: string;
  /** Which body variant arrived: `{challengeId, code}` → otp, `{token}` → magic_link. */
  submittedMethod: ChallengeMethod;
  /** Re-read under `FOR UPDATE`. null = the user row is gone. */
  userStatus: UserStatus | null;
  /** HMAC of the submitted secret equals `secret_hash` (constant-time compare, `ChallengeHasher.matches`). */
  secretMatches: boolean;
  now: Date;
}

/**
 * The confirm decision sequence (update doc §1.3.3). The ORDER is the security property:
 * the first rule that applies wins.
 */
export function decideChallenge<R extends string>(
  facts: ChallengeFacts<R>,
): ChallengeOutcome<R> {
  const {
    challenge,
    actorUserId,
    submittedMethod,
    userStatus,
    secretMatches,
    now,
  } = facts;

  if (
    !challenge ||
    challenge.userId !== actorUserId ||
    challenge.method !== submittedMethod
  ) {
    return { kind: 'not_found' };
  }
  if (challenge.attempts >= MAX_OTP_ATTEMPTS) {
    return { kind: 'exhausted' };
  }
  if (challenge.consumedAt) {
    return { kind: 'consumed', reason: challenge.consumedReason! };
  }
  if (
    now.getTime() - challenge.lastSentAt.getTime() >
    CHALLENGE_TTL_SECONDS * 1000
  ) {
    return { kind: 'expired' };
  }
  if (userStatus !== UserStatus.Active) {
    return { kind: 'user_inactive' };
  }
  if (!secretMatches) {
    const exhaustsNow =
      challenge.method === ChallengeMethod.Otp &&
      challenge.attempts + 1 >= MAX_OTP_ATTEMPTS;

    return { kind: 'mismatch', exhaustsNow };
  }
  return { kind: 'match' };
}

/** HTTP status for a consumed challenge, per reason. A `Record` so a new enum member fails the build until mapped. */
export type ConsumedStatus = 400 | 409 | 429;
export type ConsumedStatusMap<R extends string> = Record<R, ConsumedStatus>;

/**
 * Update doc §1.3.3 step 3 (and resend step 2): replaced / confirmed / user_inactive → 400,
 * attempts_exhausted → 429, admin_override / email_conflict → 409.
 */
export const EMAIL_CHANGE_CONSUMED_STATUS: ConsumedStatusMap<EmailChangeConsumedReason> =
  {
    [EmailChangeConsumedReason.Confirmed]: 400,
    [EmailChangeConsumedReason.Replaced]: 400,
    [EmailChangeConsumedReason.UserInactive]: 400,
    [EmailChangeConsumedReason.AttemptsExhausted]: 429,
    [EmailChangeConsumedReason.AdminOverride]: 409,
    [EmailChangeConsumedReason.EmailConflict]: 409,
  };

/**
 * Deletion doc 1.3.1 resend step 2 / 1.3.2 step 5: replaced / confirmed / user_inactive → 400,
 * attempts_exhausted → 429, job_exists → 409 on resend. Confirm answers `job_exists` with 202 and the
 * existing job instead, before consulting this map.
 */
export const DELETION_CONSUMED_STATUS: ConsumedStatusMap<DeletionConsumedReason> =
  {
    [DeletionConsumedReason.Confirmed]: 400,
    [DeletionConsumedReason.Replaced]: 400,
    [DeletionConsumedReason.UserInactive]: 400,
    [DeletionConsumedReason.AttemptsExhausted]: 429,
    [DeletionConsumedReason.JobExists]: 409,
  };
