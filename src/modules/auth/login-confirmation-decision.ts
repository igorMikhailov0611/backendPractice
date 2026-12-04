import { UserStatus } from '@/modules/users/entities/user.entity';

import { LoginChallenge } from './entities/login-challenge.entity';
import {
  CHALLENGE_TTL_SECONDS,
  MAX_OTP_ATTEMPTS,
} from './registration.constants';

/**
 * What `POST /auth/login/confirm` should do, once both rows are locked and re-read.
 * - `not_found`     → 400 (no such attempt, or the attempt has the other method)
 * - `exhausted`     → 429 (5 wrong codes: final, the password is required again)
 * - `consumed`      → 400 (confirmed / replaced / user_inactive)
 * - `expired`       → 400, attempts UNCHANGED
 * - `user_inactive` → consume with `user_inactive`, commit, 401 invalid_credentials
 * - `mismatch`      → OTP: attempts++ (5th → `attempts_exhausted`), 400. Magic link: 400, no counter
 * - `match`         → sign both JWTs, consume with `confirmed`, commit, 204 + cookies
 */
export type LoginConfirmationOutcome =
  | 'not_found'
  | 'exhausted'
  | 'consumed'
  | 'expired'
  | 'user_inactive'
  | 'mismatch'
  | 'match';

/** Everything the decision needs, already loaded under lock. No DB access, no clock: easy to test. */
export interface LoginConfirmationFacts {
  /** Re-read under `FOR UPDATE`. null = gone (e.g. the user was deleted → CASCADE). */
  challenge: Pick<
    LoginChallenge,
    'attempts' | 'consumedAt' | 'consumedReason' | 'lastSentAt'
  > | null;
  /** Re-read under `FOR UPDATE`. null = the user no longer exists. */
  userStatus: UserStatus | null;
  /** HMAC of the submitted secret equals `secret_hash` (constant-time compare). */
  secretMatches: boolean;
  now: Date;
}

/**
 * The confirm decision sequence (mentor's auth doc §1.3.2 "Логика подтверждения", plan B "Confirm").
 * The ORDER is the security property: the first rule that applies wins.
 */
export function decideLoginConfirmation(
  facts: LoginConfirmationFacts,
): LoginConfirmationOutcome {
  const { challenge, userStatus, secretMatches, now } = facts;

  if (!challenge) {
    return 'not_found';
  }
  if (challenge.attempts >= MAX_OTP_ATTEMPTS) {
    return 'exhausted';
  }
  if (challenge.consumedAt) {
    return 'consumed';
  }
  if (
    now.getTime() >
    challenge.lastSentAt.getTime() + CHALLENGE_TTL_SECONDS * 1000
  ) {
    return 'expired';
  }
  if (userStatus !== UserStatus.Active) {
    return 'user_inactive';
  }
  if (!secretMatches) {
    return 'mismatch';
  }
  return 'match';
}
