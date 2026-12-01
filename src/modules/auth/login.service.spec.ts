import { HttpStatus } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { User, UserStatus } from '@/modules/users/entities/user.entity';
import { UsersService } from '@/modules/users/users.service';

import { LoginFailures } from './login-failures.service';
import { LoginService } from './login.service';
import { PasswordHasher } from './password-hasher.service';
import { TokenService } from './token.service';

describe('LoginService', () => {
  let service: LoginService;
  const users = { findByEmail: jest.fn() };
  const hasher = { hash: jest.fn(), verify: jest.fn() };
  const tokens = { signPair: jest.fn() };
  const failures = { isBlocked: jest.fn(), record: jest.fn() };
  let config: Record<string, unknown>;

  const IP = '203.0.113.7';
  const dto = { email: 'a@example.com', password: 'correct horse 42' };
  const PAIR = { accessToken: 'acc', refreshToken: 'ref' };
  const user = (status: UserStatus): User => ({
    id: 'u1',
    email: dto.email,
    passwordHash: '$argon2id$real',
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

    const moduleRef = await Test.createTestingModule({
      providers: [
        LoginService,
        { provide: UsersService, useValue: users },
        { provide: PasswordHasher, useValue: hasher },
        { provide: TokenService, useValue: tokens },
        { provide: LoginFailures, useValue: failures },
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

      await expect(service.login(dto, IP)).resolves.toBe(PAIR);
      expect(hasher.verify).toHaveBeenCalledWith(
        '$argon2id$real',
        dto.password,
      );
      expect(tokens.signPair).toHaveBeenCalledWith('u1');
    });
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

    it('blocked pair: 429 rate_limit_exceeded BEFORE any DB lookup or Argon2', async () => {
      failures.isBlocked.mockResolvedValue(true);

      const error = await failure();

      expect(error.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(error.code).toBe('rate_limit_exceeded');
      expect(users.findByEmail).not.toHaveBeenCalled();
      expect(hasher.verify).not.toHaveBeenCalled();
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

  it('confirmation ON (not built yet): fails closed with 503, no tokens', async () => {
    config.LOGIN_EMAIL_CONFIRMATION_ENABLED = true;
    users.findByEmail.mockResolvedValue(user(UserStatus.Active));
    hasher.verify.mockResolvedValue(true);

    const error = await failure();

    expect(error.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(tokens.signPair).not.toHaveBeenCalled();
  });
});
