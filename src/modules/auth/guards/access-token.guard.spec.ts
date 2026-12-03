import { ExecutionContext, HttpStatus, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import type { FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { UserStatus } from '@/modules/users/entities/user.entity';
import { UsersService } from '@/modules/users/users.service';

import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { TokenService } from '../token.service';
import { AccessTokenGuard } from './access-token.guard';

const CONFIG: Record<string, string> = {
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'r'.repeat(32),
  JWT_ISSUER: 'test-issuer',
  JWT_AUDIENCE: 'test-audience',
};
const USER_ID = '6f1c2d3e-0000-4000-8000-000000000042';

describe('AccessTokenGuard', () => {
  let guard: AccessTokenGuard;
  let tokens: TokenService;
  const users = { findStatusById: jest.fn() };
  let warn: jest.SpyInstance;

  /** A fake Nest ExecutionContext around a minimal Fastify request. */
  function contextFor(
    request: Partial<FastifyRequest>,
    { isPublic = false } = {},
  ): { context: ExecutionContext; request: FastifyRequest } {
    const req = { id: 'req-1', cookies: {}, headers: {}, ...request };
    const handler = () => undefined;
    if (isPublic) Reflect.defineMetadata(IS_PUBLIC_KEY, true, handler);

    const context = {
      getHandler: () => handler,
      getClass: () => class Controller {},
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    return { context, request: req as FastifyRequest };
  }

  const withCookie = (token: string) =>
    contextFor({ cookies: { access_token: token } });

  /** Runs the guard expecting a refusal; returns the error and the logged category. */
  async function rejection(context: ExecutionContext) {
    const error = (await guard
      .canActivate(context)
      .then(() => {
        throw new Error('request was let through');
      })
      .catch((e: unknown) => e)) as ApiException;
    const calls = warn.mock.calls as unknown[][];
    const line = String(calls.at(-1)?.[0]);
    return { error, category: /category=(\w+)/.exec(line)?.[1], line };
  }

  beforeEach(async () => {
    jest.restoreAllMocks();
    users.findStatusById.mockReset();
    users.findStatusById.mockResolvedValue({
      id: USER_ID,
      status: UserStatus.Active,
    });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    const moduleRef = await Test.createTestingModule({
      providers: [
        AccessTokenGuard,
        Reflector,
        TokenService,
        { provide: JwtService, useValue: new JwtService({}) },
        { provide: ConfigService, useValue: { get: (k: string) => CONFIG[k] } },
        { provide: UsersService, useValue: users },
      ],
    }).compile();

    guard = moduleRef.get(AccessTokenGuard);
    tokens = moduleRef.get(TokenService);
  });

  describe('@Public() routes', () => {
    it('are let through without a cookie, a token check or a DB lookup', async () => {
      const { context, request } = contextFor({}, { isPublic: true });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(users.findStatusById).not.toHaveBeenCalled();
      expect(request.user).toBeUndefined();
    });
  });

  describe('accepted', () => {
    it('valid access cookie + active user → true, request.user = { userId }', async () => {
      const { accessToken } = await tokens.signPair(USER_ID);
      const { context, request } = withCookie(accessToken);

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(request.user).toEqual({ userId: USER_ID });
      expect(users.findStatusById).toHaveBeenCalledWith(USER_ID);
    });
  });

  describe('refused with 401 invalid_session; the reason only in the log', () => {
    it('no cookie → missing', async () => {
      const { context } = contextFor({});
      const { error, category } = await rejection(context);

      expect(error.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
      expect(error.code).toBe('invalid_session');
      expect(category).toBe('missing');
    });

    it('a valid token in the Authorization header is ignored → missing', async () => {
      const { accessToken } = await tokens.signPair(USER_ID);
      const { context } = contextFor({
        headers: { authorization: `Bearer ${accessToken}` },
      });

      expect((await rejection(context)).category).toBe('missing');
    });

    it('empty cookie → missing', async () => {
      expect((await rejection(withCookie('').context)).category).toBe(
        'missing',
      );
    });

    it('garbage → malformed', async () => {
      expect((await rejection(withCookie('not-a-jwt').context)).category).toBe(
        'malformed',
      );
    });

    it('a refresh token in the access cookie → refused', async () => {
      const { refreshToken } = await tokens.signPair(USER_ID);

      const { error, category } = await rejection(
        withCookie(refreshToken).context,
      );
      expect(error.code).toBe('invalid_session');
      expect(category).toBe('signature');
    });

    it('expired token → expired', async () => {
      const { accessToken } = await tokens.signPair(USER_ID);
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000);

      expect((await rejection(withCookie(accessToken).context)).category).toBe(
        'expired',
      );
    });

    it('user no longer exists → user_inactive', async () => {
      users.findStatusById.mockResolvedValue(null);
      const { accessToken } = await tokens.signPair(USER_ID);

      expect((await rejection(withCookie(accessToken).context)).category).toBe(
        'user_inactive',
      );
    });

    it.each([
      UserStatus.Pending,
      UserStatus.Blocked,
      UserStatus.Deleting,
      UserStatus.Deleted,
    ])('%s user with a valid token → user_inactive', async (status) => {
      users.findStatusById.mockResolvedValue({ id: USER_ID, status });
      const { accessToken } = await tokens.signPair(USER_ID);
      const { context, request } = withCookie(accessToken);

      expect((await rejection(context)).category).toBe('user_inactive');
      expect(request.user).toBeUndefined();
    });

    it('no DB lookup when the token itself is bad', async () => {
      await rejection(withCookie('not-a-jwt').context);

      expect(users.findStatusById).not.toHaveBeenCalled();
    });

    it('the response is identical for every reason', async () => {
      const { accessToken, refreshToken } = await tokens.signPair(USER_ID);
      const missing = (await rejection(contextFor({}).context)).error;
      const wrongKind = (await rejection(withCookie(refreshToken).context))
        .error;
      users.findStatusById.mockResolvedValue({
        id: USER_ID,
        status: UserStatus.Blocked,
      });
      const blocked = (await rejection(withCookie(accessToken).context)).error;

      expect(wrongKind.getResponse()).toEqual(missing.getResponse());
      expect(blocked.getResponse()).toEqual(missing.getResponse());
    });

    it('logs the category, never the token (AppLogger appends the request id)', async () => {
      const { refreshToken } = await tokens.signPair(USER_ID);
      const { line } = await rejection(withCookie(refreshToken).context);

      expect(line).toBe('access.rejected category=signature');
      expect(line).not.toContain(refreshToken);
    });
  });

  describe('database failure', () => {
    it('is NOT turned into a 401: the original error propagates (→ 503 via the filter)', async () => {
      const dbDown = Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      });
      users.findStatusById.mockRejectedValue(dbDown);
      const { accessToken } = await tokens.signPair(USER_ID);

      await expect(
        guard.canActivate(withCookie(accessToken).context),
      ).rejects.toBe(dbDown);
    });
  });
});
