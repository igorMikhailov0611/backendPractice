import { UserStatus } from '@/modules/users/entities/user.entity';

import { LoginChallengeConsumedReason } from './entities/login-challenge.entity';
import {
  cooldownSecondsLeft,
  decideLoginResend,
  LoginResendFacts,
} from './login-resend-decision';

describe('decideLoginResend', () => {
  const now = new Date('2026-12-03T12:00:00.000Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);

  /** A live OTP attempt of an active user, sent 2 minutes ago: the "send" baseline. */
  const facts = (
    challenge: Partial<NonNullable<LoginResendFacts['challenge']>> = {},
    userStatus: UserStatus | null = UserStatus.Active,
  ): LoginResendFacts => ({
    challenge: {
      attempts: 0,
      consumedAt: null,
      consumedReason: null,
      lastSentAt: ago(120_000),
      ...challenge,
    },
    userStatus,
    now,
  });

  it('live attempt, cooldown over → send', () => {
    expect(decideLoginResend(facts())).toEqual({ kind: 'send' });
  });

  it('no such attempt → not_found', () => {
    expect(
      decideLoginResend({
        challenge: null,
        userStatus: UserStatus.Active,
        now,
      }),
    ).toEqual({ kind: 'not_found' });
  });

  it.each([
    null,
    UserStatus.Pending,
    UserStatus.Blocked,
    UserStatus.Deleting,
    UserStatus.Deleted,
  ])('live attempt, user %s → user_inactive', (status) => {
    expect(decideLoginResend(facts({}, status))).toEqual({
      kind: 'user_inactive',
    });
  });

  it('5 wrong codes → exhausted (429), not a plain 400', () => {
    expect(
      decideLoginResend(
        facts({
          attempts: 5,
          consumedAt: ago(1_000),
          consumedReason: LoginChallengeConsumedReason.AttemptsExhausted,
        }),
      ),
    ).toEqual({ kind: 'exhausted' });
  });

  it('exhausted inside the cooldown → still exhausted (the final state wins over "wait")', () => {
    expect(
      decideLoginResend(
        facts({
          attempts: 5,
          lastSentAt: ago(10_000),
          consumedAt: ago(1_000),
          consumedReason: LoginChallengeConsumedReason.AttemptsExhausted,
        }),
      ),
    ).toEqual({ kind: 'exhausted' });
  });

  it.each([
    LoginChallengeConsumedReason.Confirmed,
    LoginChallengeConsumedReason.Replaced,
    LoginChallengeConsumedReason.UserInactive,
  ])('consumed as %s → consumed (400), even after the cooldown', (reason) => {
    expect(
      decideLoginResend(
        facts({ consumedAt: ago(1_000), consumedReason: reason }),
      ),
    ).toEqual({ kind: 'consumed' });
  });

  it('sent 1 s ago → cooldown, 59 s left', () => {
    expect(decideLoginResend(facts({ lastSentAt: ago(1_000) }))).toEqual({
      kind: 'cooldown',
      retryAfterSeconds: 59,
    });
  });

  it('sent exactly 60 s ago → send', () => {
    expect(decideLoginResend(facts({ lastSentAt: ago(60_000) }))).toEqual({
      kind: 'send',
    });
  });

  it('expired TTL (sent 11 min ago) but unconsumed → send: TTL blocks confirm, not resend', () => {
    expect(decideLoginResend(facts({ lastSentAt: ago(660_000) }))).toEqual({
      kind: 'send',
    });
  });

  it('some wrong codes but not exhausted → send (the counter is reset by the service)', () => {
    expect(decideLoginResend(facts({ attempts: 4 }))).toEqual({
      kind: 'send',
    });
  });

  describe('cooldownSecondsLeft', () => {
    it('rounds partial seconds UP', () => {
      expect(cooldownSecondsLeft(ago(59_001), now)).toBe(1);
    });
    it('is ≤ 0 once 60 s have passed', () => {
      expect(cooldownSecondsLeft(ago(60_000), now)).toBeLessThanOrEqual(0);
    });
  });
});
