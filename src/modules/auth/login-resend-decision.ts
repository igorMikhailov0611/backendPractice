import { UserStatus } from '@/modules/users/entities/user.entity';

import { LoginChallenge } from './entities/login-challenge.entity';
import {
  MAX_OTP_ATTEMPTS,
  RESEND_COOLDOWN_SECONDS,
} from './registration.constants';

/**
 * What `POST /auth/login/resend` should do, once both rows are locked and re-read.
 * - `not_found`     → 400 (no such attempt)
 * - `user_inactive` → 400 (the user is missing or not `active`). Nothing is written: unlike confirm,
 *                     the mentor's doc asks for no `user_inactive` consume here
 * - `exhausted`     → 429 (5 wrong codes: final, the password is required again)
 * - `consumed`      → 400 (confirmed / replaced / user_inactive)
 * - `cooldown`      → 429 + `retryAfterSeconds`
 * - `send`          → new secret of the same method, `attempts = 0`, `last_sent_at = now`, commit, send
 *
 * An expired TTL is NOT a refusal: "Истёкший TTL запрещает подтверждение, но не resend" (mentor 1.3.2).
 */
export type LoginResendDecision =
  | { kind: 'not_found' }
  | { kind: 'user_inactive' }
  | { kind: 'exhausted' }
  | { kind: 'consumed' }
  | { kind: 'cooldown'; retryAfterSeconds: number }
  | { kind: 'send' };

/** Everything the decision needs, already loaded under lock. No DB access, no clock: easy to test. */
export interface LoginResendFacts {
  /** Re-read under `FOR UPDATE`. null = gone (e.g. the user was deleted → CASCADE). */
  challenge: Pick<
    LoginChallenge,
    'attempts' | 'consumedAt' | 'consumedReason' | 'lastSentAt'
  > | null;
  /** Re-read under `FOR UPDATE`. null = the user no longer exists. */
  userStatus: UserStatus | null;
  now: Date;
}

/** Whole seconds until the 60 s cooldown ends, rounded UP; ≤ 0 = the cooldown is over. */
export function cooldownSecondsLeft(lastSentAt: Date, now: Date): number {
  return Math.ceil(
    (lastSentAt.getTime() + RESEND_COOLDOWN_SECONDS * 1000 - now.getTime()) /
      1000,
  );
}

/**
 * The resend decision sequence (mentor's auth doc §1.3.2 "Логика resend", plan B "Resend").
 * As in confirm, the ORDER is the security property: the first rule that applies wins.
 */
export function decideLoginResend(
  facts: LoginResendFacts,
): LoginResendDecision {
  const { challenge, userStatus, now } = facts;

  if (!challenge) {
    return { kind: 'not_found' };
  }
  if (!userStatus || userStatus !== UserStatus.Active) {
    return { kind: 'user_inactive' };
  }
  if (challenge.attempts >= MAX_OTP_ATTEMPTS) {
    return { kind: 'exhausted' };
  }
  if (challenge.consumedAt) {
    return { kind: 'consumed' };
  }
  const retryAfterSeconds = cooldownSecondsLeft(challenge.lastSentAt, now);
  if (retryAfterSeconds > 0) {
    return { kind: 'cooldown', retryAfterSeconds };
  }

  return { kind: 'send' };
}
