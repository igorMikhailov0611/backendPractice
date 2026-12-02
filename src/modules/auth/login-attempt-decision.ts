import { UserStatus } from '@/modules/users/entities/user.entity';

import { LoginChallenge } from './entities/login-challenge.entity';
import { RESEND_COOLDOWN_SECONDS } from './registration.constants';

/**
 * What a login with confirmation ON should do once the password is verified and the rows are locked.
 * - `user_inactive` → 401 invalid_credentials, no email (the status changed after the password check);
 * - `cooldown`      → 429 + `retryAfterSeconds`, no new attempt, no email;
 * - `create`        → mark the live attempt (if any) `replaced`, insert a new one, commit, send.
 */
export type NewAttemptDecision =
  | { kind: 'user_inactive' }
  | { kind: 'cooldown'; retryAfterSeconds: number }
  | { kind: 'create' };

/** Everything the decision needs, already loaded under lock. No DB access, no clock: easy to test. */
export interface NewAttemptFacts {
  /** Re-read under `FOR UPDATE`. null = the user was deleted after the password check. */
  userStatus: UserStatus | null;
  /** The user's live attempt (`consumed_at IS NULL`), if any. At most one: partial unique index. */
  live: Pick<LoginChallenge, 'lastSentAt'> | null;
  now: Date;
}

/**
 * Plan B "Login" 5.2–5.3 (mentor's auth doc §1.3.1).
 * The 60 s cooldown is per USER, not per request: it stops a password holder from
 * flooding the victim's inbox by calling login in a loop.
 */
export function decideNewAttempt(facts: NewAttemptFacts): NewAttemptDecision {
  const { userStatus, live, now } = facts;
  if (userStatus !== UserStatus.Active) {
    return { kind: 'user_inactive' };
  }
  if (live) {
    const retryAfterSeconds = Math.ceil(
      (live.lastSentAt.getTime() +
        RESEND_COOLDOWN_SECONDS * 1000 -
        now.getTime()) /
        1000,
    );
    if (retryAfterSeconds > 0) {
      return { kind: 'cooldown', retryAfterSeconds };
    }
  }

  return { kind: 'create' };
}
