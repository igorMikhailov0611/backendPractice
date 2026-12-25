import { ChallengeMethod } from '@/modules/auth/entities/registration-challenge.entity';
import { EmailChangeConsumedReason as Reason } from '@/modules/users/entities/email-change-challenge.entity';
import { UserStatus } from '@/modules/users/entities/user.entity';

import {
  ChallengeFacts,
  ChallengeRow,
  decideChallenge,
  EMAIL_CHANGE_CONSUMED_STATUS,
} from './challenge-decision';

const now = new Date('2026-12-25T12:00:00.000Z');
const secondsAgo = (s: number) => new Date(now.getTime() - s * 1000);
const ACTOR = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

/** A live, untouched OTP challenge of an active user, with the right secret. Override one fact per test. */
const facts = (
  overrides: Partial<Omit<ChallengeFacts<Reason>, 'challenge'>> & {
    challenge?: Partial<ChallengeRow<Reason>> | null;
  } = {},
): ChallengeFacts<Reason> => {
  const { challenge, ...rest } = overrides;
  return {
    actorUserId: ACTOR,
    submittedMethod: ChallengeMethod.Otp,
    userStatus: UserStatus.Active,
    secretMatches: true,
    now,
    ...rest,
    challenge:
      challenge === null
        ? null
        : {
            userId: ACTOR,
            method: ChallengeMethod.Otp,
            attempts: 0,
            consumedAt: null,
            consumedReason: null,
            lastSentAt: secondsAgo(60),
            ...challenge,
          },
  };
};

const consumed = (consumedReason: Reason, attempts = 0) => ({
  consumedAt: secondsAgo(10),
  consumedReason,
  attempts,
});

describe('decideChallenge', () => {
  describe('not_found (400): the row is not usable by this request', () => {
    it('no such challenge', () => {
      expect(decideChallenge(facts({ challenge: null }))).toEqual({
        kind: 'not_found',
      });
    });

    it("another user's challenge looks exactly like a missing one", () => {
      expect(decideChallenge(facts({ challenge: { userId: OTHER } }))).toEqual({
        kind: 'not_found',
      });
    });

    it('a magic-link body against an OTP challenge (and the reverse)', () => {
      expect(
        decideChallenge(facts({ submittedMethod: ChallengeMethod.MagicLink })),
      ).toEqual({ kind: 'not_found' });
      expect(
        decideChallenge(
          facts({ challenge: { method: ChallengeMethod.MagicLink } }),
        ),
      ).toEqual({ kind: 'not_found' });
    });

    it('wins over everything else, even another user’s exhausted row', () => {
      expect(
        decideChallenge(
          facts({
            challenge: {
              userId: OTHER,
              ...consumed(Reason.AttemptsExhausted, 5),
            },
          }),
        ),
      ).toEqual({ kind: 'not_found' });
    });
  });

  describe('exhausted (429)', () => {
    it('five OTP entries used: final, even with the right code now', () => {
      expect(
        decideChallenge(
          facts({ challenge: consumed(Reason.AttemptsExhausted, 5) }),
        ),
      ).toEqual({ kind: 'exhausted' });
    });

    it('is checked before expiry and before the user status', () => {
      expect(
        decideChallenge(
          facts({
            challenge: {
              ...consumed(Reason.AttemptsExhausted, 5),
              lastSentAt: secondsAgo(3600),
            },
            userStatus: UserStatus.Blocked,
          }),
        ),
      ).toEqual({ kind: 'exhausted' });
    });
  });

  describe('consumed (status from the reason map)', () => {
    it.each([
      Reason.Confirmed,
      Reason.Replaced,
      Reason.UserInactive,
      Reason.AdminOverride,
      Reason.EmailConflict,
    ])(
      '%s → consumed with that reason, even with the right secret',
      (reason) => {
        expect(decideChallenge(facts({ challenge: consumed(reason) }))).toEqual(
          {
            kind: 'consumed',
            reason,
          },
        );
      },
    );

    it('is checked before expiry: a confirmed + old challenge is "consumed", not "expired"', () => {
      expect(
        decideChallenge(
          facts({
            challenge: {
              ...consumed(Reason.Confirmed),
              lastSentAt: secondsAgo(3600),
            },
          }),
        ),
      ).toEqual({ kind: 'consumed', reason: Reason.Confirmed });
    });
  });

  describe('expired (400, attempts unchanged)', () => {
    it('one second past last_sent_at + 10 min', () => {
      expect(
        decideChallenge(facts({ challenge: { lastSentAt: secondsAgo(601) } })),
      ).toEqual({ kind: 'expired' });
    });

    it('exactly at 10 min is still valid', () => {
      expect(
        decideChallenge(facts({ challenge: { lastSentAt: secondsAgo(600) } })),
      ).toEqual({ kind: 'match' });
    });

    it('is checked before the user status (no state change for an old message)', () => {
      expect(
        decideChallenge(
          facts({
            challenge: { lastSentAt: secondsAgo(601) },
            userStatus: UserStatus.Blocked,
          }),
        ),
      ).toEqual({ kind: 'expired' });
    });
  });

  describe('user_inactive (consume, 401)', () => {
    it.each([UserStatus.Blocked, UserStatus.Pending, null])(
      'status %s, even with the right secret',
      (userStatus) => {
        expect(decideChallenge(facts({ userStatus }))).toEqual({
          kind: 'user_inactive',
        });
      },
    );

    it('is checked before the secret: a blocked user learns nothing about the code', () => {
      expect(
        decideChallenge(
          facts({ userStatus: UserStatus.Blocked, secretMatches: false }),
        ),
      ).toEqual({ kind: 'user_inactive' });
    });
  });

  describe('mismatch (400)', () => {
    it('OTP entries 1–4: counted, not yet exhausting', () => {
      for (const attempts of [0, 1, 2, 3]) {
        expect(
          decideChallenge(
            facts({ challenge: { attempts }, secretMatches: false }),
          ),
        ).toEqual({ kind: 'mismatch', exhaustsNow: false });
      }
    });

    it('the 5th wrong OTP exhausts now (consume attempts_exhausted, still 400)', () => {
      expect(
        decideChallenge(
          facts({ challenge: { attempts: 4 }, secretMatches: false }),
        ),
      ).toEqual({ kind: 'mismatch', exhaustsNow: true });
    });

    it('a wrong magic link never exhausts (no counter)', () => {
      expect(
        decideChallenge(
          facts({
            submittedMethod: ChallengeMethod.MagicLink,
            challenge: { method: ChallengeMethod.MagicLink, attempts: 4 },
            secretMatches: false,
          }),
        ),
      ).toEqual({ kind: 'mismatch', exhaustsNow: false });
    });
  });

  describe('match', () => {
    it('the 5th entry can still succeed', () => {
      expect(decideChallenge(facts({ challenge: { attempts: 4 } }))).toEqual({
        kind: 'match',
      });
    });

    it('magic link', () => {
      expect(
        decideChallenge(
          facts({
            submittedMethod: ChallengeMethod.MagicLink,
            challenge: { method: ChallengeMethod.MagicLink },
          }),
        ),
      ).toEqual({ kind: 'match' });
    });
  });
});

describe('EMAIL_CHANGE_CONSUMED_STATUS (update doc §1.3.3 step 3)', () => {
  it.each([
    [Reason.Confirmed, 400],
    [Reason.Replaced, 400],
    [Reason.UserInactive, 400],
    [Reason.AttemptsExhausted, 429],
    [Reason.AdminOverride, 409],
    [Reason.EmailConflict, 409],
  ])('%s → %i', (reason, status) => {
    expect(EMAIL_CHANGE_CONSUMED_STATUS[reason]).toBe(status);
  });
});
