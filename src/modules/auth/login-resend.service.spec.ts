import { HttpStatus } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { MailDeliveryError } from '@/modules/mail/mail-delivery.error';
import { MailService } from '@/modules/mail/mail.service';
import { UserStatus } from '@/modules/users/entities/user.entity';
import { UsersService } from '@/modules/users/users.service';

import { ChallengeSecrets } from './challenge-secrets.service';
import {
  LoginChallenge,
  LoginChallengeConsumedReason,
} from './entities/login-challenge.entity';
import { ChallengeMethod } from './entities/registration-challenge.entity';
import { LoginResendService } from './login-resend.service';

// @Transactional() needs a real DataSource. In unit tests it becomes a no-op decorator.
jest.mock('typeorm-transactional', () => ({
  Transactional: () => () => undefined,
}));

const ATTEMPT_ID = '3f2b8c1e-9d4a-4c6b-8e7f-1a2b3c4d5e6f';
const USER_ID = 'u1';
const EMAIL = 'user@example.com';
const OLD_CODE = '123456';
const NEW_CODE = '654321';
const NEW_LINK_SECRET = 'q3Jd0Yb8kC1xZr7mW2nE5tLp9sVa4uHf6gKi0oNyR8c';

describe('LoginResendService', () => {
  let service: LoginResendService;
  /** Real HMAC with a test key; only the random generators are pinned, so "old ≠ new" is deterministic. */
  const secrets = new ChallengeSecrets({
    get: () => 'k'.repeat(32),
  } as unknown as ConfigService);

  /** The one row in our fake table. `save` mutates it in place, like a committed UPDATE would. */
  let row: LoginChallenge | null;
  let userStatus: UserStatus | null;
  const challenges = {
    findOne: jest.fn(({ where }: { where: { id: string } }) =>
      Promise.resolve(row && row.id === where.id ? row : null),
    ),
    save: jest.fn((c: LoginChallenge) => Promise.resolve(c)),
  };
  const users = {
    lockById: jest.fn(() =>
      Promise.resolve(
        userStatus ? { id: USER_ID, email: EMAIL, status: userStatus } : null,
      ),
    ),
  };
  const mail = {
    sendLoginOtp: jest.fn(),
    sendLoginMagicLink: jest.fn(),
  };

  const makeRow = (
    overrides: Partial<LoginChallenge> = {},
  ): LoginChallenge => ({
    id: ATTEMPT_ID,
    userId: USER_ID,
    method: ChallengeMethod.Otp,
    secretHash: secrets.hmac(OLD_CODE),
    lastSentAt: new Date(Date.now() - 120_000),
    attempts: 0,
    consumedAt: null,
    consumedReason: null,
    createdAt: new Date(),
    ...overrides,
  });

  const resend = () => service.resend({ attemptId: ATTEMPT_ID });
  /** The thrown ApiException, or fails the test if the call succeeded. */
  const error = () =>
    resend().then(
      () => {
        throw new Error('expected an error');
      },
      (e: ApiException) => e,
    );

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(secrets, 'generateOtp').mockReturnValue(NEW_CODE);
    jest.spyOn(secrets, 'generateMagicToken').mockReturnValue(NEW_LINK_SECRET);
    mail.sendLoginOtp.mockResolvedValue(undefined);
    mail.sendLoginMagicLink.mockResolvedValue(undefined);
    userStatus = UserStatus.Active;
    row = makeRow();

    const moduleRef = await Test.createTestingModule({
      providers: [
        LoginResendService,
        { provide: UsersService, useValue: users },
        { provide: getRepositoryToken(LoginChallenge), useValue: challenges },
        { provide: ChallengeSecrets, useValue: secrets },
        { provide: MailService, useValue: mail },
      ],
    }).compile();
    service = moduleRef.get(LoginResendService);
  });

  it('→ 202 body with the SAME attemptId; new code emailed; old code no longer matches', async () => {
    await expect(resend()).resolves.toEqual({
      confirmationRequired: true,
      method: ChallengeMethod.Otp,
      attemptId: ATTEMPT_ID,
      expiresInSeconds: 600,
      resendAfterSeconds: 60,
    });

    expect(mail.sendLoginOtp).toHaveBeenCalledWith(EMAIL, NEW_CODE);
    expect(secrets.matches(OLD_CODE, row!.secretHash)).toBe(false);
    expect(secrets.matches(NEW_CODE, row!.secretHash)).toBe(true);
  });

  it('resets attempts and restarts last_sent_at', async () => {
    row = makeRow({ attempts: 4 });
    const before = Date.now();

    await resend();

    expect(row.attempts).toBe(0);
    expect(row.lastSentAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(row.consumedAt).toBeNull();
  });

  it('locks the user BEFORE the challenge (same order as login and confirm)', async () => {
    await resend();

    expect(users.lockById).toHaveBeenCalledWith(USER_ID);
    expect(users.lockById.mock.invocationCallOrder[0]).toBeLessThan(
      challenges.findOne.mock.invocationCallOrder[1],
    );
    expect(challenges.findOne.mock.calls[1][0]).toMatchObject({
      lock: { mode: 'pessimistic_write' },
    });
  });

  it('cooldown (sent 10 s ago) → 429 + retryAfterSeconds, nothing changed, no email', async () => {
    row = makeRow({ lastSentAt: new Date(Date.now() - 10_000) });

    const e = await error();

    expect(e.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(e.code).toBe('rate_limit_exceeded');
    expect(e.retryAfterSeconds).toBeGreaterThan(0);
    expect(e.retryAfterSeconds).toBeLessThanOrEqual(50);
    expect(secrets.matches(OLD_CODE, row.secretHash)).toBe(true);
    expect(challenges.save).not.toHaveBeenCalled();
    expect(mail.sendLoginOtp).not.toHaveBeenCalled();
  });

  it('exhausted → 429, the attempt is NOT revived', async () => {
    row = makeRow({
      attempts: 5,
      consumedAt: new Date(),
      consumedReason: LoginChallengeConsumedReason.AttemptsExhausted,
    });

    expect((await error()).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(row.attempts).toBe(5);
    expect(challenges.save).not.toHaveBeenCalled();
    expect(mail.sendLoginOtp).not.toHaveBeenCalled();
  });

  it('expired TTL but unconsumed → 202', async () => {
    row = makeRow({ lastSentAt: new Date(Date.now() - 11 * 60_000) });

    await expect(resend()).resolves.toMatchObject({ attemptId: ATTEMPT_ID });
    expect(mail.sendLoginOtp).toHaveBeenCalledWith(EMAIL, NEW_CODE);
  });

  it.each([
    LoginChallengeConsumedReason.Confirmed,
    LoginChallengeConsumedReason.Replaced,
    LoginChallengeConsumedReason.UserInactive,
  ])('consumed as %s → 400, no email', async (reason) => {
    row = makeRow({ consumedAt: new Date(), consumedReason: reason });

    const e = await error();
    expect(e.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(e.code).toBe('bad_request');
    expect(mail.sendLoginOtp).not.toHaveBeenCalled();
  });

  it('user blocked meanwhile → 400, no email, nothing written', async () => {
    userStatus = UserStatus.Blocked;

    expect((await error()).getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(challenges.save).not.toHaveBeenCalled();
    expect(mail.sendLoginOtp).not.toHaveBeenCalled();
  });

  it('unknown attemptId → 400, nothing locked', async () => {
    row = null;

    expect((await error()).getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(users.lockById).not.toHaveBeenCalled();
  });

  it('SMTP failure → 503 with Retry-After; the NEW hash stays, the old code still fails', async () => {
    mail.sendLoginOtp.mockRejectedValue(new MailDeliveryError());

    const e = await error();

    expect(e.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(e.code).toBe('service_unavailable');
    expect(e.retryAfterSeconds).toBe(60);
    expect(secrets.matches(OLD_CODE, row!.secretHash)).toBe(false);
    expect(secrets.matches(NEW_CODE, row!.secretHash)).toBe(true);
  });

  it('magic-link attempt → stays magic_link, emails `attemptId.secret`', async () => {
    row = makeRow({ method: ChallengeMethod.MagicLink });

    await expect(resend()).resolves.toMatchObject({
      method: ChallengeMethod.MagicLink,
    });
    expect(mail.sendLoginMagicLink).toHaveBeenCalledWith(
      EMAIL,
      `${ATTEMPT_ID}.${NEW_LINK_SECRET}`,
    );
    expect(mail.sendLoginOtp).not.toHaveBeenCalled();
  });
});
