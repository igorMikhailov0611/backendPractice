import { HttpStatus, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { UserStatus } from '@/modules/users/entities/user.entity';
import { UsersService } from '@/modules/users/users.service';

import { RefreshService } from './refresh.service';
import { TokenService } from './token.service';

const CONFIG: Record<string, string> = {
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'r'.repeat(32),
  JWT_ISSUER: 'test-issuer',
  JWT_AUDIENCE: 'test-audience',
};
const USER_ID = '6f1c2d3e-0000-4000-8000-000000000042';

describe('RefreshService', () => {
  let service: RefreshService;
  let tokens: TokenService;
  const users = { findStatusById: jest.fn() };
  let warn: jest.SpyInstance;

  beforeEach(async () => {
    jest.restoreAllMocks();
    users.findStatusById.mockReset();
    users.findStatusById.mockResolvedValue({
      id: USER_ID,
      status: UserStatus.Active,
    });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();

    const moduleRef = await Test.createTestingModule({
      providers: [
        RefreshService,
        TokenService,
        { provide: JwtService, useValue: new JwtService({}) },
        { provide: ConfigService, useValue: { get: (k: string) => CONFIG[k] } },
        { provide: UsersService, useValue: users },
      ],
    }).compile();

    service = moduleRef.get(RefreshService);
    tokens = moduleRef.get(TokenService);
  });

  /** Runs refresh expecting a 401; returns the error and the logged category. */
  async function rejection(token: string | undefined) {
    const error = (await service
      .refresh(token)
      .then(() => {
        throw new Error('refresh succeeded');
      })
      .catch((e: unknown) => e)) as ApiException;
    const line = String((warn.mock.calls as unknown[][]).at(-1)?.[0]);
    return { error, category: /category=(\w+)/.exec(line)?.[1], line };
  }

  it('valid refresh token + active user → a new pair for the same user', async () => {
    const { refreshToken } = await tokens.signPair(USER_ID);

    const pair = await service.refresh(refreshToken);

    await expect(tokens.verify(pair.accessToken, 'access')).resolves.toBe(
      USER_ID,
    );
    await expect(tokens.verify(pair.refreshToken, 'refresh')).resolves.toBe(
      USER_ID,
    );
    expect(users.findStatusById).toHaveBeenCalledWith(USER_ID);
  });

  it.each([
    ['no cookie', undefined, 'missing'],
    ['empty cookie', '', 'missing'],
    ['garbage', 'not-a-jwt', 'malformed'],
  ])('%s → 401 invalid_session (%s)', async (_, token, expected) => {
    const { error, category } = await rejection(token);

    expect(error.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
    expect(error.code).toBe('invalid_session');
    expect(category).toBe(expected);
    expect(users.findStatusById).not.toHaveBeenCalled();
  });

  it('an ACCESS token in the refresh cookie → 401 (signed with the other key)', async () => {
    const { accessToken } = await tokens.signPair(USER_ID);

    const { error, category } = await rejection(accessToken);

    expect(error.code).toBe('invalid_session');
    expect(category).toBe('signature');
  });

  it.each([UserStatus.Pending, UserStatus.Blocked, UserStatus.Deleted])(
    'user is %s → 401 user_inactive, no new tokens',
    async (status) => {
      users.findStatusById.mockResolvedValue({ id: USER_ID, status });
      const signPair = jest.spyOn(tokens, 'signPair');
      const { refreshToken } = await tokens.signPair(USER_ID);
      signPair.mockClear();

      const { error, category } = await rejection(refreshToken);

      expect(error.code).toBe('invalid_session');
      expect(category).toBe('user_inactive');
      expect(signPair).not.toHaveBeenCalled();
    },
  );

  it('user row gone → 401 user_inactive', async () => {
    users.findStatusById.mockResolvedValue(null);
    const { refreshToken } = await tokens.signPair(USER_ID);

    const { category } = await rejection(refreshToken);

    expect(category).toBe('user_inactive');
  });

  it('a DB failure propagates as is (the filter makes it 503), not a 401', async () => {
    const dbDown = new Error('connection terminated');
    users.findStatusById.mockRejectedValue(dbDown);
    const { refreshToken } = await tokens.signPair(USER_ID);

    await expect(service.refresh(refreshToken)).rejects.toBe(dbDown);
  });

  it('the token never appears in the log line', async () => {
    const { accessToken } = await tokens.signPair(USER_ID);

    const { line } = await rejection(accessToken);

    expect(line).not.toContain(accessToken);
    // The request id is appended by AppLogger, not by the service (see app-logger.spec.ts).
    expect(line).toBe('refresh.failed category=signature');
  });
});
