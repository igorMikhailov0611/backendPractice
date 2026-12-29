import { HttpStatus, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { MailDeliveryError } from '@/modules/mail/mail-delivery.error';
import { MailService } from '@/modules/mail/mail.service';
import { User, UserStatus } from '@/modules/users/entities/user.entity';
import { UsersService } from '@/modules/users/users.service';

import { ChallengeSecrets } from './challenge-secrets.service';
import {
  LoginChallenge,
  LoginChallengeConsumedReason,
} from './entities/login-challenge.entity';
import { ChallengeMethod } from './entities/registration-challenge.entity';
import { LoginFailures } from './login-failures.service';
import { LoginService } from './login.service';
import { PasswordHasher } from './password-hasher.service';
import { TokenService } from './token.service';

// @Transactional() needs a real DataSource. In unit tests it becomes a no-op decorator.
jest.mock('typeorm-transactional', () => ({
  Transactional: () => () => undefined,
}));

describe('LoginService', () => {
  let service: LoginService;
  const users = { findByEmail: jest.fn(), lockById: jest.fn() };
  const challenges = { findOne: jest.fn(), save: jest.fn(), create: jest.fn() };
  const secrets = {
    generateOtp: jest.fn(),
    generateMagicToken: jest.fn(),
    hmac: jest.fn(),
  };
  const mail = { sendLoginOtp: jest.fn(), sendLoginMagicLink: jest.fn() };
  const hasher = { hash: jest.fn(), verify: jest.fn() };
  const tokens = { signPair: jest.fn() };
  const failures = {
    isBlocked: jest.fn(),
    record: jest.fn(),
    emailHash: jest.fn(),
  };
  const EMAIL_HASH = 'e'.repeat(64);
  let config: Record<string, unknown>;

  const IP = '203.0.113.7';
  const dto = { email: 'a@example.com', password: 'correct horse 42' };
  const PAIR = { accessToken: 'acc', refreshToken: 'ref' };
  const user = (status: UserStatus): User => ({
    id: 'u1',
    email: dto.email,
    passwordHash: '$argon2id$real',
    displayName: null,
    photoKey: null,
    status,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  /** The thrown error, so different failures can be compared field by field. */
  const failure = (): Promise<ApiException> =>
    service.login(dto, IP).then(
      () => {
        throw new Error('login succeeded');
      },
      (error: ApiException) => error,
    );

  beforeEach(async () => {
    jest.resetAllMocks();
    config = { LOGIN_EMAIL_CONFIRMATION_ENABLED: false };
    hasher.hash.mockResolvedValue('$argon2id$dummy');
    tokens.signPair.mockResolvedValue(PAIR);
    failures.isBlocked.mockResolvedValue(false);
    failures.emailHash.mockReturnValue(EMAIL_HASH);
    users.findByEmail.mockResolvedValue(null);

    const moduleRef = await Test.createTestingModule({
      providers: [
        LoginService,
        { provide: UsersService, useValue: users },
        { provide: PasswordHasher, useValue: hasher },
        { provide: TokenService, useValue: tokens },
        { provide: LoginFailures, useValue: failures },
        { provide: getRepositoryToken(LoginChallenge), useValue: challenges },
        { provide: ChallengeSecrets, useValue: secrets },
        { provide: MailService, useValue: mail },
        { provide: ConfigService, useValue: { get: (k: string) => config[k] } },
      ],
    }).compile();
    await moduleRef.init(); // runs onModuleInit → dummy hash

    service = moduleRef.get(LoginService);
  });

  it('computes the dummy hash once at startup with the real hasher', () => {
    expect(hasher.hash).toHaveBeenCalledTimes(1);
  });

  describe('success', () => {
    it('active user + right password → a token pair for that user', async () => {
      users.findByEmail.mockResolvedValue(user(UserStatus.Active));
      hasher.verify.mockResolvedValue(true);

      await expect(service.login(dto, IP)).resolves.toEqual({
        kind: 'session',
        tokens: PAIR,
      });
      expect(hasher.verify).toHaveBeenCalledWith(
        '$argon2id$real',
        dto.password,
      );
      expect(tokens.signPair).toHaveBeenCalledWith('u1');
    });
  });

  describe('audit log (mentor 1.5)', () => {
    /** Every line the service logged in this test, as one string. */
    const logged = () =>
      [
        ...(logSpy.mock.calls as unknown[][]),
        ...(warnSpy.mock.calls as unknown[][]),
      ]
        .map((args) => String(args[0]))
        .join('\n');
    let logSpy: jest.SpyInstance;
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    });
    afterEach(() => jest.restoreAllMocks());

    it('direct login → login.succeeded with the user id', async () => {
      users.findByEmail.mockResolvedValue(user(UserStatus.Active));
      hasher.verify.mockResolvedValue(true);

      await service.login(dto, IP);

      expect(logged()).toContain('login.succeeded userId=u1');
    });

    it.each([
      ['unknown_email', null, false],
      ['wrong_password', UserStatus.Active, false],
      ['user_inactive', UserStatus.Blocked, true],
    ] as const)(
      '%s → a login.failed line with that reason, never the email or password',
      async (reason, status, passwordOk) => {
        users.findByEmail.mockResolvedValue(status ? user(status) : null);
        hasher.verify.mockResolvedValue(passwordOk);

        await failure();

        const out = logged();
        expect(out).toMatch(new RegExp(`login\\.failed\\b.*reason=${reason}`));
        expect(out).not.toContain(dto.email);
        expect(out).not.toContain(dto.password);
        expect(out).not.toContain('$argon2id$');
      },
    );

    it('unknown email → identified by emailHash (there is no userId)', async () => {
      users.findByEmail.mockResolvedValue(null);
      hasher.verify.mockResolvedValue(false);

      await failure();

      expect(logged()).toContain(`emailHash=${EMAIL_HASH}`);
    });

    it.each([
      [UserStatus.Deleting, true, 'user_inactive'],
      [UserStatus.Deleting, false, 'wrong_password'],
      [UserStatus.Deleted, false, 'wrong_password'],
    ] as const)(
      'a %s user (password ok: %s) → login.failed without userId or emailHash; status says why (deletion doc 1.5)',
      async (status, passwordOk, reason) => {
        users.findByEmail.mockResolvedValue(user(status));
        hasher.verify.mockResolvedValue(passwordOk);

        await failure();

        expect(logged()).toContain(
          `login.failed reason=${reason} status=${status}`,
        );
        expect(logged()).not.toContain('u1');
        expect(logged()).not.toContain(EMAIL_HASH);
      },
    );

    it('a blocked user keeps userId and emailHash (only deletion drops them)', async () => {
      users.findByEmail.mockResolvedValue(user(UserStatus.Blocked));
      hasher.verify.mockResolvedValue(true);

      await failure();

      expect(logged()).toContain(
        `login.failed reason=user_inactive userId=u1 emailHash=${EMAIL_HASH} status=blocked`,
      );
    });

    it('(email, IP) limit → login.rate_limited with the email hash, not the email', async () => {
      failures.isBlocked.mockResolvedValue(true);

      await failure();

      expect(logged()).toContain(
        `login.rate_limited limiter=email_ip emailHash=${EMAIL_HASH}`,
      );
      expect(logged()).not.toContain(dto.email);
    });

    it.each([
      [
        'an account under deletion',
        () => users.findByEmail.mockResolvedValue(user(UserStatus.Deleting)),
      ],
      [
        'a failed lookup (privacy first)',
        () => users.findByEmail.mockRejectedValue(new Error('db down')),
      ],
    ])(
      '(email, IP) limit for %s → login.rate_limited without the email hash, still 429',
      async (_name, arrange) => {
        failures.isBlocked.mockResolvedValue(true);
        arrange();

        const error = await failure();

        expect(error.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
        expect(warnSpy).toHaveBeenCalledWith(
          'login.rate_limited limiter=email_ip',
        );
        expect(hasher.verify).not.toHaveBeenCalled();
      },
    );
  });

  describe('every failure is the same 401 invalid_credentials', () => {
    it('unknown email: still runs Argon2, against the dummy hash', async () => {
      users.findByEmail.mockResolvedValue(null);
      hasher.verify.mockResolvedValue(false);

      const error = await failure();

      expect(error.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
      expect(error.code).toBe('invalid_credentials');
      expect(hasher.verify).toHaveBeenCalledTimes(1);
      expect(hasher.verify).toHaveBeenCalledWith(
        '$argon2id$dummy',
        dto.password,
      );
    });

    it('wrong password', async () => {
      users.findByEmail.mockResolvedValue(user(UserStatus.Active));
      hasher.verify.mockResolvedValue(false);

      expect((await failure()).code).toBe('invalid_credentials');
      expect(hasher.verify).toHaveBeenCalledTimes(1);
    });

    it.each([
      UserStatus.Pending,
      UserStatus.Blocked,
      UserStatus.Deleting,
      UserStatus.Deleted,
    ])(
      '%s user with the RIGHT password: 401, and Argon2 still ran once',
      async (status) => {
        users.findByEmail.mockResolvedValue(user(status));
        hasher.verify.mockResolvedValue(true);

        expect((await failure()).code).toBe('invalid_credentials');
        // Skipping Argon2 for inactive users would make them answer faster than
        // a wrong password, which leaks "this email exists but is not active".
        expect(hasher.verify).toHaveBeenCalledTimes(1);
        expect(tokens.signPair).not.toHaveBeenCalled();
      },
    );

    it('anonymized row (password_hash null): 401, Argon2 runs once against the dummy hash', async () => {
      users.findByEmail.mockResolvedValue({
        ...user(UserStatus.Deleted),
        passwordHash: null,
      });
      hasher.verify.mockResolvedValue(true);

      expect((await failure()).code).toBe('invalid_credentials');
      expect(hasher.verify).toHaveBeenCalledTimes(1);
      expect(hasher.verify).toHaveBeenCalledWith(
        '$argon2id$dummy',
        dto.password,
      );
      expect(tokens.signPair).not.toHaveBeenCalled();
    });

    it('the response body is identical for unknown email, wrong password and inactive user', async () => {
      users.findByEmail.mockResolvedValue(null);
      hasher.verify.mockResolvedValue(false);
      const unknown = await failure();

      users.findByEmail.mockResolvedValue(user(UserStatus.Active));
      const wrongPassword = await failure();

      users.findByEmail.mockResolvedValue(user(UserStatus.Blocked));
      hasher.verify.mockResolvedValue(true);
      const blocked = await failure();

      expect(wrongPassword.getResponse()).toEqual(unknown.getResponse());
      expect(blocked.getResponse()).toEqual(unknown.getResponse());
    });

    it('never signs tokens on failure', async () => {
      users.findByEmail.mockResolvedValue(null);
      hasher.verify.mockResolvedValue(false);

      await failure();

      expect(tokens.signPair).not.toHaveBeenCalled();
    });
  });

  describe('(email, IP) failure limit', () => {
    it('every kind of failure is recorded for the (email, IP) pair', async () => {
      users.findByEmail.mockResolvedValue(null);
      hasher.verify.mockResolvedValue(false);
      await failure();

      users.findByEmail.mockResolvedValue(user(UserStatus.Active));
      await failure();

      users.findByEmail.mockResolvedValue(user(UserStatus.Pending));
      hasher.verify.mockResolvedValue(true);
      await failure();

      expect(failures.record).toHaveBeenCalledTimes(3);
      expect(failures.record).toHaveBeenCalledWith(dto.email, IP);
    });

    it('a successful login records nothing', async () => {
      users.findByEmail.mockResolvedValue(user(UserStatus.Active));
      hasher.verify.mockResolvedValue(true);

      await service.login(dto, IP);

      expect(failures.isBlocked).toHaveBeenCalledWith(dto.email, IP);
      expect(failures.record).not.toHaveBeenCalled();
    });

    it('blocked pair: 429 rate_limit_exceeded BEFORE Argon2; the user lookup only shapes the log line', async () => {
      failures.isBlocked.mockResolvedValue(true);

      const error = await failure();

      expect(error.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(error.code).toBe('rate_limit_exceeded');
      expect(hasher.verify).not.toHaveBeenCalled();
      // One lookup, AFTER the limiter decided (deletion doc 1.5: is the hash allowed in the line?).
      expect(users.findByEmail).toHaveBeenCalledTimes(1);
      expect(failures.isBlocked.mock.invocationCallOrder[0]).toBeLessThan(
        users.findByEmail.mock.invocationCallOrder[0],
      );
      expect(failures.record).not.toHaveBeenCalled();
    });

    it('blocked pair: 429 even with the right password, and it is not recorded again', async () => {
      failures.isBlocked.mockResolvedValue(true);
      users.findByEmail.mockResolvedValue(user(UserStatus.Active));
      hasher.verify.mockResolvedValue(true);

      expect((await failure()).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(tokens.signPair).not.toHaveBeenCalled();
      expect(failures.record).not.toHaveBeenCalled();
    });
  });

  it('a signing failure (503) is passed through', async () => {
    users.findByEmail.mockResolvedValue(user(UserStatus.Active));
    hasher.verify.mockResolvedValue(true);
    const unavailable = new ApiException(
      HttpStatus.SERVICE_UNAVAILABLE,
      'service_unavailable',
      'x',
    );
    tokens.signPair.mockRejectedValue(unavailable);

    await expect(service.login(dto, IP)).rejects.toBe(unavailable);
  });

  describe('confirmation ON', () => {
    const ACTIVE = user(UserStatus.Active);
    const NEW_ID = 'att-new';

    beforeEach(() => {
      config.LOGIN_EMAIL_CONFIRMATION_ENABLED = true;
      config.LOGIN_EMAIL_CONFIRMATION_METHOD = 'otp';
      users.findByEmail.mockResolvedValue(ACTIVE);
      hasher.verify.mockResolvedValue(true);
      users.lockById.mockResolvedValue(ACTIVE);
      challenges.findOne.mockResolvedValue(null);
      challenges.create.mockImplementation((data: object) => ({ ...data }));
      challenges.save.mockImplementation((row: Partial<LoginChallenge>) =>
        Promise.resolve(row.id ? row : { ...row, id: NEW_ID }),
      );
      secrets.generateOtp.mockReturnValue('042137');
      secrets.generateMagicToken.mockReturnValue('SECRET43');
      secrets.hmac.mockReturnValue('a'.repeat(64));
      mail.sendLoginOtp.mockResolvedValue(undefined);
      mail.sendLoginMagicLink.mockResolvedValue(undefined);
    });

    it('OTP: 202 body, the HMAC is stored, the raw code goes only to the email', async () => {
      const result = await service.login(dto, IP);

      expect(result).toEqual({
        kind: 'confirmation_required',
        body: {
          confirmationRequired: true,
          method: ChallengeMethod.Otp,
          attemptId: NEW_ID,
          expiresInSeconds: 600,
          resendAfterSeconds: 60,
        },
      });
      expect(JSON.stringify(result)).not.toContain('042137');
      expect(challenges.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'u1',
          method: ChallengeMethod.Otp,
          secretHash: 'a'.repeat(64),
        }),
      );
      expect(mail.sendLoginOtp).toHaveBeenCalledWith(dto.email, '042137');
      expect(tokens.signPair).not.toHaveBeenCalled();
    });

    it('magic link: the emailed token is attemptId.secret', async () => {
      config.LOGIN_EMAIL_CONFIRMATION_METHOD = 'magic_link';

      await service.login(dto, IP);

      expect(mail.sendLoginMagicLink).toHaveBeenCalledWith(
        dto.email,
        `${NEW_ID}.SECRET43`,
      );
      expect(secrets.hmac).toHaveBeenCalledWith('SECRET43');
    });

    it('locks the users row BEFORE the live challenge', async () => {
      await service.login(dto, IP);

      expect(users.lockById).toHaveBeenCalledWith('u1');
      expect(users.lockById.mock.invocationCallOrder[0]).toBeLessThan(
        challenges.findOne.mock.invocationCallOrder[0],
      );
      expect(challenges.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ lock: { mode: 'pessimistic_write' } }),
      );
    });

    it('an older live attempt is marked replaced, before the new one is inserted', async () => {
      const old = {
        id: 'att-old',
        lastSentAt: new Date(Date.now() - 120_000),
        consumedAt: null,
        consumedReason: null,
      };
      challenges.findOne.mockResolvedValue(old);

      await service.login(dto, IP);

      expect(challenges.save).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          id: 'att-old',
          consumedReason: LoginChallengeConsumedReason.Replaced,
          consumedAt: expect.any(Date) as Date,
        }),
      );
      expect(challenges.save).toHaveBeenCalledTimes(2);
    });

    it('live attempt sent < 60 s ago: 429 + retryAfterSeconds, nothing written, no email', async () => {
      challenges.findOne.mockResolvedValue({
        id: 'att-old',
        lastSentAt: new Date(Date.now() - 10_000),
        consumedAt: null,
      });

      const error = await failure();

      expect(error.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(error.retryAfterSeconds).toBeGreaterThan(0);
      expect(error.retryAfterSeconds).toBeLessThanOrEqual(60);
      expect(challenges.save).not.toHaveBeenCalled();
      expect(mail.sendLoginOtp).not.toHaveBeenCalled();
    });

    it('user became inactive between the password check and the lock: 401, no email', async () => {
      users.lockById.mockResolvedValue(user(UserStatus.Blocked));

      const error = await failure();

      expect(error.code).toBe('invalid_credentials');
      expect(challenges.save).not.toHaveBeenCalled();
      expect(mail.sendLoginOtp).not.toHaveBeenCalled();
    });

    it.each([
      [
        UserStatus.Blocked,
        'login.failed reason=user_inactive userId=u1 status=blocked',
      ],
      [
        UserStatus.Deleting,
        'login.failed reason=user_inactive status=deleting',
      ],
    ])(
      'the race with a %s status → audit line from the LOCKED status',
      async (status, line) => {
        users.lockById.mockResolvedValue(user(status));
        const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();

        await failure();

        expect(log).toHaveBeenCalledWith(line);
      },
    );

    it('SMTP failure: 503 with attemptId + retryAfterSeconds, the attempt is kept, no secret', async () => {
      mail.sendLoginOtp.mockRejectedValue(new MailDeliveryError());

      const error = await failure();

      expect(error.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(error.code).toBe('service_unavailable');
      expect(error.extra).toEqual({
        confirmationRequired: true,
        method: ChallengeMethod.Otp,
        attemptId: NEW_ID,
      });
      expect(error.retryAfterSeconds).toBe(60);
      expect(JSON.stringify(error.extra)).not.toContain('042137');
      // Saved once (the insert), never reset or deleted afterwards.
      expect(challenges.save).toHaveBeenCalledTimes(1);
    });

    it('a non-SMTP error from the mailer is not disguised as 503', async () => {
      const bug = new TypeError('boom');
      mail.sendLoginOtp.mockRejectedValue(bug);

      await expect(service.login(dto, IP)).rejects.toBe(bug);
    });

    it('wrong password with confirmation ON: still the plain 401, no challenge', async () => {
      hasher.verify.mockResolvedValue(false);

      expect((await failure()).code).toBe('invalid_credentials');
      expect(users.lockById).not.toHaveBeenCalled();
    });
  });
});
