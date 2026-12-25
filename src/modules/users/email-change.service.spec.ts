import { HttpStatus, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { ChallengeMethod } from '@/modules/auth/entities/registration-challenge.entity';
import { MailDeliveryError } from '@/modules/mail/mail-delivery.error';
import { MailService } from '@/modules/mail/mail.service';

import { EmailChangeHasher } from './challenges/email-change-hasher.service';
import {
  consumedChallengeError,
  EmailChangeService,
  type SubmittedSecret,
} from './email-change.service';
import {
  EmailChangeChallenge,
  EmailChangeConsumedReason,
} from './entities/email-change-challenge.entity';
import { User, UserStatus } from './entities/user.entity';

// @Transactional() needs a real DataSource: a no-op here. Locking, the savepoint against a real unique
// index and the commit-before-throw behaviour are proven in test/users-email-change.e2e-spec.ts.
jest.mock('typeorm-transactional', () => ({
  ...jest.requireActual<object>('typeorm-transactional'),
  Transactional: () => () => undefined,
}));

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHALLENGE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CURRENT = 'me@example.com';
const NEW = 'new@example.com';
const CODE = '123456';

describe('EmailChangeService', () => {
  let service: EmailChangeService;
  const hasher = new EmailChangeHasher({
    get: () => 'e'.repeat(32),
  } as unknown as ConfigService);
  let method: string;

  /** Fake tables: one user row, one challenge row. `save` mutates in place like a committed UPDATE. */
  let user: Pick<User, 'id' | 'email' | 'status'> | null;
  let challenge: EmailChangeChallenge | null;
  let emailTaken: boolean;

  const users = {
    findOne: jest.fn(() => Promise.resolve(user ? { ...user } : null)),
    existsBy: jest.fn(() => Promise.resolve(emailTaken)),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    query: jest.fn(() => Promise.resolve([])),
  };
  const challenges = {
    findOne: jest.fn(({ where }: { where: { id?: string; userId: string } }) =>
      Promise.resolve(
        challenge &&
          challenge.userId === where.userId &&
          (where.id === undefined
            ? challenge.consumedAt === null
            : challenge.id === where.id)
          ? challenge
          : null,
      ),
    ),
    create: jest.fn((data: Partial<EmailChangeChallenge>) => ({ ...data })),
    save: jest.fn((row: EmailChangeChallenge) =>
      Promise.resolve(Object.assign(row, { id: row.id ?? 'new-challenge' })),
    ),
  };
  const mail = {
    sendEmailChangeOtp: jest.fn(),
    sendEmailChangeMagicLink: jest.fn(),
  };

  const liveChallenge = (
    overrides: Partial<EmailChangeChallenge> = {},
  ): EmailChangeChallenge => ({
    id: CHALLENGE_ID,
    userId: USER_ID,
    newEmail: NEW,
    method: ChallengeMethod.Otp,
    secretHash: hasher.hmac(CODE),
    lastSentAt: new Date(Date.now() - 120_000),
    attempts: 0,
    consumedAt: null,
    consumedReason: null,
    createdAt: new Date(),
    ...overrides,
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    method = 'otp';
    user = { id: USER_ID, email: CURRENT, status: UserStatus.Active };
    challenge = null;
    emailTaken = false;
    mail.sendEmailChangeOtp.mockResolvedValue(undefined);
    mail.sendEmailChangeMagicLink.mockResolvedValue(undefined);
    users.update.mockResolvedValue({ affected: 1 });

    const moduleRef = await Test.createTestingModule({
      providers: [
        EmailChangeService,
        { provide: getRepositoryToken(User), useValue: users },
        {
          provide: getRepositoryToken(EmailChangeChallenge),
          useValue: challenges,
        },
        { provide: EmailChangeHasher, useValue: hasher },
        { provide: MailService, useValue: mail },
        { provide: ConfigService, useValue: { get: () => method } },
      ],
    }).compile();
    service = moduleRef.get(EmailChangeService);
  });
  afterEach(() => jest.restoreAllMocks());

  /** The thrown ApiException's status + code (fails the test if the call succeeded). */
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => {
        throw new Error('expected an error');
      },
      (error: unknown) => {
        if (!(error instanceof ApiException)) throw error;
        return { status: error.getStatus(), code: error.code, error };
      },
    );

  describe('start', () => {
    it('creates an OTP challenge for the new address, mails it there, returns the safe 202 body', async () => {
      const body = await service.start(USER_ID, NEW);

      expect(body).toEqual({
        confirmationRequired: true,
        method: 'otp',
        challengeId: 'new-challenge',
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      });
      const [to, code] = mail.sendEmailChangeOtp.mock.calls[0] as [
        string,
        string,
      ];
      expect(to).toBe(NEW);
      expect(code).toMatch(/^\d{6}$/);
      // Only the HMAC is stored, and it matches the code that was mailed.
      const saved = challenges.save.mock.calls[0][0];
      expect(saved).toMatchObject({
        userId: USER_ID,
        newEmail: NEW,
        method: 'otp',
      });
      expect(hasher.matches(code, saved.secretHash)).toBe(true);
    });

    it('EMAIL_CHANGE_METHOD=magic_link → a `challengeId.secret` token', async () => {
      method = 'magic_link';

      await service.start(USER_ID, NEW);

      const [, token] = mail.sendEmailChangeMagicLink.mock.calls[0] as [
        string,
        string,
      ];
      expect(token).toMatch(/^new-challenge\.[A-Za-z0-9_-]{43}$/);
    });

    it.each([
      ['missing', null],
      ['blocked', UserStatus.Blocked],
    ])(
      'a %s user (status changed after the access check) → 401',
      async (_, status) => {
        user = status ? { id: USER_ID, email: CURRENT, status } : null;

        expect(await failure(service.start(USER_ID, NEW))).toMatchObject({
          status: HttpStatus.UNAUTHORIZED,
          code: 'invalid_session',
        });
      },
    );

    it('the current address → 409, no challenge', async () => {
      expect(await failure(service.start(USER_ID, CURRENT))).toMatchObject({
        status: 409,
      });
      expect(challenges.save).not.toHaveBeenCalled();
    });

    it('an address someone holds → 409, no message', async () => {
      emailTaken = true;

      expect((await failure(service.start(USER_ID, NEW))).status).toBe(409);
      expect(mail.sendEmailChangeOtp).not.toHaveBeenCalled();
    });

    it('a live challenge younger than 60 s → 429 with the remaining seconds', async () => {
      challenge = liveChallenge({ lastSentAt: new Date(Date.now() - 20_000) });

      const { status, error } = await failure(service.start(USER_ID, NEW));

      expect(status).toBe(429);
      expect(error.retryAfterSeconds).toBe(40);
    });

    it('an older live challenge is consumed as `replaced` BEFORE the new insert', async () => {
      challenge = liveChallenge();
      const old = challenge;

      await service.start(USER_ID, 'other@example.com');

      expect(old.consumedReason).toBe(EmailChangeConsumedReason.Replaced);
      expect(challenges.save.mock.calls[0][0]).toBe(old);
    });

    it('SMTP failure after the commit → 503 with challengeId, method, retryAfterSeconds; never the secret', async () => {
      mail.sendEmailChangeOtp.mockRejectedValue(new MailDeliveryError());

      const { status, error } = await failure(service.start(USER_ID, NEW));

      expect(status).toBe(503);
      expect(error.extra).toEqual({
        confirmationRequired: true,
        method: 'otp',
        challengeId: 'new-challenge',
      });
      expect(error.retryAfterSeconds).toBe(60);
      expect(JSON.stringify(error.extra)).not.toMatch(/\d{6}/);
    });

    it('a non-SMTP error from the mailer propagates unchanged', async () => {
      mail.sendEmailChangeOtp.mockRejectedValue(new TypeError('bug'));

      await expect(service.start(USER_ID, NEW)).rejects.toBeInstanceOf(
        TypeError,
      );
    });
  });

  describe('resend', () => {
    it('after the pause: new secret, attempts reset, same method; mailed to new_email', async () => {
      challenge = liveChallenge({ attempts: 3 });
      const oldHash = challenge.secretHash;

      const body = await service.resend(USER_ID, CHALLENGE_ID);

      expect(body.challengeId).toBe(CHALLENGE_ID);
      expect(challenge.attempts).toBe(0);
      expect(challenge.secretHash).not.toBe(oldHash);
      const [to, code] = mail.sendEmailChangeOtp.mock.calls[0] as [
        string,
        string,
      ];
      expect(to).toBe(NEW);
      expect(hasher.matches(code, challenge.secretHash)).toBe(true);
    });

    it('keeps the challenge’s own method even if the config changed', async () => {
      challenge = liveChallenge({ method: ChallengeMethod.MagicLink });
      method = 'otp';

      await service.resend(USER_ID, CHALLENGE_ID);

      expect(mail.sendEmailChangeMagicLink).toHaveBeenCalled();
    });

    it('unknown id, or another user’s challenge → 400', async () => {
      challenge = liveChallenge({ userId: 'someone-else' });

      expect(
        (await failure(service.resend(USER_ID, CHALLENGE_ID))).status,
      ).toBe(400);
    });

    it('within 60 s → 429', async () => {
      challenge = liveChallenge({ lastSentAt: new Date() });

      expect(
        (await failure(service.resend(USER_ID, CHALLENGE_ID))).status,
      ).toBe(429);
    });

    it('an inactive user → 401', async () => {
      user = { id: USER_ID, email: CURRENT, status: UserStatus.Deleting };

      expect(
        (await failure(service.resend(USER_ID, CHALLENGE_ID))).status,
      ).toBe(401);
    });

    it.each([
      [EmailChangeConsumedReason.Confirmed, 400],
      [EmailChangeConsumedReason.AttemptsExhausted, 429],
      [EmailChangeConsumedReason.AdminOverride, 409],
    ])('consumed as %s → %i', async (reason, status) => {
      challenge = liveChallenge({
        consumedAt: new Date(),
        consumedReason: reason,
      });

      expect(
        (await failure(service.resend(USER_ID, CHALLENGE_ID))).status,
      ).toBe(status);
    });

    it('SMTP failure → 503 with the same safe fields', async () => {
      challenge = liveChallenge();
      mail.sendEmailChangeOtp.mockRejectedValue(new MailDeliveryError());

      const { status, error } = await failure(
        service.resend(USER_ID, CHALLENGE_ID),
      );

      expect(status).toBe(503);
      expect(error.extra).toMatchObject({ challengeId: CHALLENGE_ID });
    });
  });

  describe('confirm', () => {
    const otp = (code = CODE): SubmittedSecret => ({
      challengeId: CHALLENGE_ID,
      method: ChallengeMethod.Otp,
      secret: code,
    });
    const queries = () =>
      users.query.mock.calls.map((c) => (c as unknown[])[0]);

    it('the right code → email UPDATE inside a savepoint, consumed `confirmed`, the new profile row', async () => {
      challenge = liveChallenge();

      await service.confirm(USER_ID, otp());

      expect(users.update).toHaveBeenCalledWith(
        { id: USER_ID },
        { email: NEW },
      );
      expect(queries()).toEqual([
        'SAVEPOINT email_change_update',
        'RELEASE SAVEPOINT email_change_update',
      ]);
      expect(challenge.consumedReason).toBe(
        EmailChangeConsumedReason.Confirmed,
      );
    });

    it('a unique violation → ROLLBACK TO SAVEPOINT, consumed `email_conflict`, 409', async () => {
      challenge = liveChallenge();
      users.update.mockRejectedValue(
        Object.assign(new Error('dup'), { driverError: { code: '23505' } }),
      );

      expect((await failure(service.confirm(USER_ID, otp()))).status).toBe(409);
      expect(queries()).toEqual([
        'SAVEPOINT email_change_update',
        'ROLLBACK TO SAVEPOINT email_change_update',
      ]);
      expect(challenge.consumedReason).toBe(
        EmailChangeConsumedReason.EmailConflict,
      );
    });

    it('any other DB error propagates and consumes nothing (the code stays usable)', async () => {
      challenge = liveChallenge();
      users.update.mockRejectedValue(new Error('connection lost'));

      await expect(service.confirm(USER_ID, otp())).rejects.toThrow(
        'connection lost',
      );
      expect(challenge.consumedAt).toBeNull();
    });

    it('a wrong OTP → 400 and attempts + 1', async () => {
      challenge = liveChallenge({ attempts: 2 });

      expect(
        (await failure(service.confirm(USER_ID, otp('000000')))).status,
      ).toBe(400);
      expect(challenge.attempts).toBe(3);
      expect(challenge.consumedAt).toBeNull();
    });

    it('the 5th wrong OTP → still 400, and consumed `attempts_exhausted` in the same save', async () => {
      challenge = liveChallenge({ attempts: 4 });

      expect(
        (await failure(service.confirm(USER_ID, otp('000000')))).status,
      ).toBe(400);
      expect(challenge).toMatchObject({
        attempts: 5,
        consumedReason: EmailChangeConsumedReason.AttemptsExhausted,
      });
    });

    it('after that → 429', async () => {
      challenge = liveChallenge({
        attempts: 5,
        consumedAt: new Date(),
        consumedReason: EmailChangeConsumedReason.AttemptsExhausted,
      });

      expect((await failure(service.confirm(USER_ID, otp()))).status).toBe(429);
    });

    it('a wrong magic link → 400 and NO counter', async () => {
      challenge = liveChallenge({ method: ChallengeMethod.MagicLink });

      await failure(
        service.confirm(USER_ID, {
          challengeId: CHALLENGE_ID,
          method: ChallengeMethod.MagicLink,
          secret: 'x'.repeat(43),
        }),
      );

      expect(challenge.attempts).toBe(0);
      expect(challenges.save).not.toHaveBeenCalled();
    });

    it('expired → 400, attempts unchanged', async () => {
      challenge = liveChallenge({ lastSentAt: new Date(Date.now() - 601_000) });

      expect((await failure(service.confirm(USER_ID, otp()))).status).toBe(400);
      expect(challenge.attempts).toBe(0);
    });

    it('the user became inactive → consumed `user_inactive`, 401', async () => {
      challenge = liveChallenge();
      user = { id: USER_ID, email: CURRENT, status: UserStatus.Blocked };

      expect((await failure(service.confirm(USER_ID, otp()))).status).toBe(401);
      expect(challenge.consumedReason).toBe(
        EmailChangeConsumedReason.UserInactive,
      );
      expect(users.update).not.toHaveBeenCalled();
    });

    it('not found / wrong method → 400', async () => {
      challenge = liveChallenge({ method: ChallengeMethod.MagicLink });

      expect((await failure(service.confirm(USER_ID, otp()))).status).toBe(400);
      challenge = null;
      expect((await failure(service.confirm(USER_ID, otp()))).status).toBe(400);
    });

    it('already confirmed → 400; admin_override → 409', async () => {
      challenge = liveChallenge({
        consumedAt: new Date(),
        consumedReason: EmailChangeConsumedReason.Confirmed,
      });
      expect((await failure(service.confirm(USER_ID, otp()))).status).toBe(400);

      challenge = liveChallenge({
        consumedAt: new Date(),
        consumedReason: EmailChangeConsumedReason.AdminOverride,
      });
      expect((await failure(service.confirm(USER_ID, otp()))).status).toBe(409);
    });
  });

  it.each(Object.values(EmailChangeConsumedReason))(
    'consumedChallengeError(%s) has a code that matches its status',
    (reason) => {
      const error = consumedChallengeError(reason);
      const expected = {
        400: 'bad_request',
        409: 'conflict',
        429: 'rate_limit_exceeded',
      };
      expect(error.code).toBe(expected[error.getStatus() as 400 | 409 | 429]);
    },
  );
});
