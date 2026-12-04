import { UserStatus } from '@/modules/users/entities/user.entity';

import { LoginChallengeConsumedReason } from './entities/login-challenge.entity';
import {
  decideLoginConfirmation,
  LoginConfirmationFacts,
} from './login-confirmation-decision';

const now = new Date('2026-12-02T12:00:00.000Z');
const secondsAgo = (s: number) => new Date(now.getTime() - s * 1000);

/** A live, untouched attempt of an active user, with the right secret. Override one fact per test. */
const facts = (
  overrides: Partial<Omit<LoginConfirmationFacts, 'challenge'>> & {
    challenge?: Partial<
      NonNullable<LoginConfirmationFacts['challenge']>
    > | null;
  } = {},
): LoginConfirmationFacts => {
  const { challenge, ...rest } = overrides;
  return {
    userStatus: UserStatus.Active,
    secretMatches: true,
    now,
    ...rest,
    challenge:
      challenge === null
        ? null
        : {
            attempts: 0,
            consumedAt: null,
            consumedReason: null,
            lastSentAt: secondsAgo(60),
            ...challenge,
          },
  };
};

const consumed = (reason: LoginChallengeConsumedReason, attempts = 0) => ({
  consumedAt: secondsAgo(10),
  consumedReason: reason,
  attempts,
});

describe('decideLoginConfirmation', () => {
  describe('each rule on its own', () => {
    it('match: live attempt, active user, right secret', () => {
      expect(decideLoginConfirmation(facts())).toBe('match');
    });

    it('not_found: no row', () => {
      expect(decideLoginConfirmation(facts({ challenge: null }))).toBe(
        'not_found',
      );
    });

    it('exhausted: 5 wrong codes', () => {
      expect(
        decideLoginConfirmation(
          facts({
            challenge: consumed(
              LoginChallengeConsumedReason.AttemptsExhausted,
              5,
            ),
          }),
        ),
      ).toBe('exhausted');
    });

    it.each([
      LoginChallengeConsumedReason.Confirmed,
      LoginChallengeConsumedReason.Replaced,
      LoginChallengeConsumedReason.UserInactive,
    ])('consumed: %s', (reason) => {
      expect(
        decideLoginConfirmation(facts({ challenge: consumed(reason) })),
      ).toBe('consumed');
    });

    it('expired: one second past last_sent_at + 10 min', () => {
      expect(
        decideLoginConfirmation(
          facts({ challenge: { lastSentAt: secondsAgo(601) } }),
        ),
      ).toBe('expired');
    });

    it('not expired exactly at the 10-minute mark', () => {
      expect(
        decideLoginConfirmation(
          facts({ challenge: { lastSentAt: secondsAgo(600) } }),
        ),
      ).toBe('match');
    });

    it.each([
      null,
      UserStatus.Pending,
      UserStatus.Blocked,
      UserStatus.Deleting,
      UserStatus.Deleted,
    ])('user_inactive: user %s', (userStatus) => {
      expect(decideLoginConfirmation(facts({ userStatus }))).toBe(
        'user_inactive',
      );
    });

    it('mismatch: wrong secret', () => {
      expect(decideLoginConfirmation(facts({ secretMatches: false }))).toBe(
        'mismatch',
      );
    });

    it('4 wrong codes so far + the right one → match (the 5th input is still checked)', () => {
      expect(
        decideLoginConfirmation(facts({ challenge: { attempts: 4 } })),
      ).toBe('match');
    });
  });

  describe('order: the first rule that applies wins', () => {
    it('exhausted beats everything, even the right code from a blocked user after expiry', () => {
      expect(
        decideLoginConfirmation(
          facts({
            userStatus: UserStatus.Blocked,
            challenge: {
              ...consumed(LoginChallengeConsumedReason.AttemptsExhausted, 5),
              lastSentAt: secondsAgo(3600),
            },
          }),
        ),
      ).toBe('exhausted');
    });

    it('consumed beats expired and user_inactive', () => {
      expect(
        decideLoginConfirmation(
          facts({
            userStatus: UserStatus.Blocked,
            challenge: {
              ...consumed(LoginChallengeConsumedReason.Replaced),
              lastSentAt: secondsAgo(3600),
            },
          }),
        ),
      ).toBe('consumed');
    });

    it('expired beats user_inactive: an expired attempt is not consumed as user_inactive', () => {
      expect(
        decideLoginConfirmation(
          facts({
            userStatus: UserStatus.Blocked,
            challenge: { lastSentAt: secondsAgo(601) },
          }),
        ),
      ).toBe('expired');
    });

    it('expired beats mismatch: a wrong code on an expired attempt costs no attempt', () => {
      expect(
        decideLoginConfirmation(
          facts({
            secretMatches: false,
            challenge: { lastSentAt: secondsAgo(601) },
          }),
        ),
      ).toBe('expired');
    });

    it('user_inactive beats mismatch and match', () => {
      for (const secretMatches of [true, false]) {
        expect(
          decideLoginConfirmation(
            facts({ userStatus: UserStatus.Blocked, secretMatches }),
          ),
        ).toBe('user_inactive');
      }
    });
  });
});
