import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { ChallengeMethod } from '@/modules/auth/entities/registration-challenge.entity';
import { MailDeliveryError } from '@/modules/mail/mail-delivery.error';
import { MailService } from '@/modules/mail/mail.service';

import { DeletionHasher } from '../challenges/deletion-hasher.service';
import {
  DeletionChallenge,
  DeletionConsumedReason,
} from '../entities/deletion-challenge.entity';
import { DeletionJob } from '../entities/deletion-job.entity';
import { User, UserStatus } from '../entities/user.entity';
import { DeletionChallengeService } from './deletion-challenge.service';

// @Transactional() is a no-op here; the commit-before-mail order is proven in the e2e suite.
jest.mock('typeorm-transactional', () => ({
  ...jest.requireActual<object>('typeorm-transactional'),
  Transactional: () => () => undefined,
}));

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHALLENGE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const EMAIL = 'me@example.com';

describe('DeletionChallengeService', () => {
  let service: DeletionChallengeService;
  const hasher = new DeletionHasher({
    get: () => 'd'.repeat(32),
  } as unknown as ConfigService);
  let method: string;
  let logs: string[];

  let user: Pick<User, 'id' | 'email' | 'status'> | null;
  let challenge: DeletionChallenge | null;
  let jobExists: boolean;

  const users = {
    findOne: jest.fn(() => Promise.resolve(user ? { ...user } : null)),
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
    create: jest.fn((data: Partial<DeletionChallenge>) => ({ ...data })),
    save: jest.fn((row: DeletionChallenge) =>
      Promise.resolve(Object.assign(row, { id: row.id ?? 'new-challenge' })),
    ),
  };
  const jobs = { existsBy: jest.fn(() => Promise.resolve(jobExists)) };
  const mail = { sendDeletionOtp: jest.fn(), sendDeletionMagicLink: jest.fn() };

  const liveChallenge = (
    overrides: Partial<DeletionChallenge> = {},
  ): DeletionChallenge => ({
    id: CHALLENGE_ID,
    userId: USER_ID,
    method: ChallengeMethod.Otp,
    secretHash: hasher.hmac('123456'),
    lastSentAt: new Date(Date.now() - 120_000),
    attempts: 3,
    consumedAt: null,
    consumedReason: null,
    createdAt: new Date(),
    ...overrides,
  });

  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as ApiException,
    );

  beforeEach(async () => {
    jest.clearAllMocks();
    logs = [];
    for (const level of ['log', 'warn'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((m: string) => void logs.push(m));
    }
    method = 'otp';
    user = { id: USER_ID, email: EMAIL, status: UserStatus.Active };
    challenge = null;
    jobExists = false;
    mail.sendDeletionOtp.mockResolvedValue(undefined);
    mail.sendDeletionMagicLink.mockResolvedValue(undefined);

    const moduleRef = await Test.createTestingModule({
      providers: [
        DeletionChallengeService,
        { provide: getRepositoryToken(User), useValue: users },
        {
          provide: getRepositoryToken(DeletionChallenge),
          useValue: challenges,
        },
        { provide: getRepositoryToken(DeletionJob), useValue: jobs },
        { provide: DeletionHasher, useValue: hasher },
        { provide: MailService, useValue: mail },
        { provide: ConfigService, useValue: { get: () => method } },
      ],
    }).compile();
    service = moduleRef.get(DeletionChallengeService);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('start', () => {
    it('OTP: stores only the HMAC, mails the code to the CURRENT address, answers the safe fields', async () => {
      const result = await service.start(USER_ID);

      expect(result).toEqual({
        confirmationRequired: true,
        method: 'otp',
        challengeId: 'new-challenge',
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      });
      const [to, code] = mail.sendDeletionOtp.mock.calls[0] as [string, string];
      expect(to).toBe(EMAIL);
      const saved = challenges.save.mock.calls[0][0];
      expect(saved.secretHash).toBe(hasher.hmac(code));
      expect(saved.attempts).toBeUndefined(); // the column default (0)
    });

    it('magic link: `challengeId.secret` in the link', async () => {
      method = 'magic_link';
      await service.start(USER_ID);
      const [to, token] = mail.sendDeletionMagicLink.mock.calls[0] as [
        string,
        string,
      ];
      expect(to).toBe(EMAIL);
      expect(token.startsWith('new-challenge.')).toBe(true);
    });

    it('the user is not active any more → 401, nothing written', async () => {
      user = { id: USER_ID, email: EMAIL, status: UserStatus.Blocked };
      expect((await failure(service.start(USER_ID))).getStatus()).toBe(401);
      user = null;
      expect((await failure(service.start(USER_ID))).getStatus()).toBe(401);
      expect(challenges.save).not.toHaveBeenCalled();
    });

    it('a job exists → 409, no message', async () => {
      jobExists = true;
      expect((await failure(service.start(USER_ID))).getStatus()).toBe(409);
      expect(mail.sendDeletionOtp).not.toHaveBeenCalled();
    });

    it('a live challenge younger than 60 s → 429 with retryAfterSeconds', async () => {
      challenge = liveChallenge({ lastSentAt: new Date(Date.now() - 10_000) });
      const error = await failure(service.start(USER_ID));
      expect(error.getStatus()).toBe(429);
      expect(error.retryAfterSeconds).toBeGreaterThan(0);
    });

    it('after the pause the live one is consumed as replaced, BEFORE the insert', async () => {
      const old = liveChallenge();
      challenge = old;

      await service.start(USER_ID);

      expect(old.consumedReason).toBe(DeletionConsumedReason.Replaced);
      expect(challenges.save.mock.calls[0][0]).toBe(old);
      expect(challenges.save).toHaveBeenCalledTimes(2);
    });

    it('SMTP failure → 503 with challengeId + method, never the secret or the email', async () => {
      mail.sendDeletionOtp.mockRejectedValue(new MailDeliveryError());

      const error = await failure(service.start(USER_ID));

      expect(error.getStatus()).toBe(503);
      expect(JSON.stringify(error.extra)).not.toContain(EMAIL);
      expect(error.retryAfterSeconds).toBe(60);
      expect(error.extra).toEqual({
        confirmationRequired: true,
        method: 'otp',
        challengeId: 'new-challenge',
      });
    });

    it('any other mail error propagates unchanged', async () => {
      const bug = new TypeError('bug');
      mail.sendDeletionOtp.mockRejectedValue(bug);
      await expect(service.start(USER_ID)).rejects.toBe(bug);
    });

    it('logs carry no user id, challenge id or email', async () => {
      await service.start(USER_ID);
      for (const line of logs) {
        expect(line).not.toContain(USER_ID);
        expect(line).not.toContain('new-challenge');
        expect(line).not.toContain(EMAIL);
      }
    });
  });

  describe('resend', () => {
    it('after 60 s: new secret, attempts reset, same method', async () => {
      challenge = liveChallenge({ method: ChallengeMethod.MagicLink });
      method = 'otp'; // a config change affects only NEW challenges
      const oldHash = challenge.secretHash;

      const result = await service.resend(USER_ID, CHALLENGE_ID);

      expect(result).toMatchObject({
        challengeId: CHALLENGE_ID,
        method: 'magic_link',
      });
      expect(challenge.attempts).toBe(0);
      expect(challenge.secretHash).not.toBe(oldHash);
      expect(mail.sendDeletionMagicLink).toHaveBeenCalled();
    });

    it("unknown (or another user's) id → 400", async () => {
      expect(
        (await failure(service.resend(USER_ID, CHALLENGE_ID))).getStatus(),
      ).toBe(400);
    });

    it.each([
      [DeletionConsumedReason.Replaced, 400],
      [DeletionConsumedReason.AttemptsExhausted, 429],
      [DeletionConsumedReason.JobExists, 409],
    ])('consumed as %s → %i', async (reason, status) => {
      challenge = liveChallenge({
        consumedAt: new Date(),
        consumedReason: reason,
      });
      expect(
        (await failure(service.resend(USER_ID, CHALLENGE_ID))).getStatus(),
      ).toBe(status);
    });

    it('within 60 s → 429', async () => {
      challenge = liveChallenge({ lastSentAt: new Date() });
      expect(
        (await failure(service.resend(USER_ID, CHALLENGE_ID))).getStatus(),
      ).toBe(429);
    });

    it('an expired TTL is NOT a refusal (resend restarts it)', async () => {
      challenge = liveChallenge({
        lastSentAt: new Date(Date.now() - 3_600_000),
      });
      await expect(
        service.resend(USER_ID, CHALLENGE_ID),
      ).resolves.toBeDefined();
    });
  });
});
