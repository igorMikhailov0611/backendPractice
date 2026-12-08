import { randomUUID } from 'node:crypto';

import { Controller, Get } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '@/modules/auth/types/authenticated-user';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { grantPermission } from './e2e/rbac';

/** Test-only protected route (no @Public()): proves a refreshed access cookie is accepted. */
@Controller('e2e-refresh-probe')
class ProtectedProbeController {
  @Get('me')
  @RequirePermission('users', 'read')
  me(@CurrentUser() user: AuthenticatedUser): AuthenticatedUser {
    return user;
  }
}

describe('POST /auth/refresh + POST /auth/logout (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;

  beforeAll(async () => {
    app = await createE2eApp({ controllers: [ProtectedProbeController] });
    db = app.get(DataSource);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetDatabase(app);
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const PASSWORD = 'correct horse 42';
  const INVALID_SESSION = {
    statusCode: 401,
    code: 'invalid_session',
    message: 'Authentication required',
  };

  async function loggedInUser() {
    const email = `refresh-${randomUUID()}@example.com`;
    const registered = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email, password: PASSWORD },
    });
    expect(registered.statusCode).toBe(201);
    // Since RBAC Step 4 the probe also needs users@read; no bootstrap / default role yet (Steps 5–6).
    await grantPermission(
      app,
      registered.json<{ id: string }>().id,
      'users',
      'read',
    );

    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: PASSWORD },
    });
    expect(login.statusCode).toBe(204);

    const cookie = (name: string) =>
      login.cookies.find((c) => c.name === name)!.value;
    return {
      userId: registered.json<{ id: string }>().id,
      accessToken: cookie('access_token'),
      refreshToken: cookie('refresh_token'),
    };
  }

  const refresh = (cookies: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/auth/refresh', cookies });

  describe('refresh', () => {
    it('valid refresh cookie → 204 + a new pair with the right attributes, no body', async () => {
      const { refreshToken } = await loggedInUser();

      const res = await refresh({ refresh_token: refreshToken });

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
      const access = res.cookies.find((c) => c.name === 'access_token')!;
      const newRefresh = res.cookies.find((c) => c.name === 'refresh_token')!;
      expect(access).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
        path: '/',
        maxAge: 900,
      });
      expect(newRefresh).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
        path: '/auth/refresh',
        maxAge: 2_592_000,
      });
    });

    it('the new access cookie is accepted by a protected route', async () => {
      const { userId, refreshToken } = await loggedInUser();
      const res = await refresh({ refresh_token: refreshToken });
      const access = res.cookies.find((c) => c.name === 'access_token')!;

      const probe = await app.inject({
        method: 'GET',
        url: '/e2e-refresh-probe/me',
        cookies: { access_token: access.value },
      });
      expect(probe.statusCode).toBe(200);
      expect(probe.json()).toEqual({ userId });
    });

    it('no cookie → 401 invalid_session, no Set-Cookie', async () => {
      const res = await refresh();

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(INVALID_SESSION);
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it('an access token in the refresh cookie → 401', async () => {
      const { accessToken } = await loggedInUser();

      const res = await refresh({ refresh_token: accessToken });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(INVALID_SESSION);
    });

    it('a blocked user can no longer refresh, although the token is valid', async () => {
      const { userId, refreshToken } = await loggedInUser();
      await db.query(`UPDATE users SET status = 'blocked' WHERE id = $1`, [
        userId,
      ]);

      const res = await refresh({ refresh_token: refreshToken });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(INVALID_SESSION);
      expect(res.headers['set-cookie']).toBeUndefined();
    });
  });

  describe('logout', () => {
    const logout = (cookies: Record<string, string> = {}) =>
      app.inject({ method: 'POST', url: '/auth/logout', cookies });

    it('without any cookie → 204 and two clearing Set-Cookie lines', async () => {
      const res = await logout();

      expect(res.statusCode).toBe(204);
      const access = res.cookies.find((c) => c.name === 'access_token')!;
      const refreshCookie = res.cookies.find(
        (c) => c.name === 'refresh_token',
      )!;
      // Same Path/Secure/SameSite as when set, otherwise the browser keeps the real cookie.
      expect(access).toMatchObject({ value: '', path: '/', secure: true });
      expect(refreshCookie).toMatchObject({
        value: '',
        path: '/auth/refresh',
        secure: true,
      });
      expect(access.domain).toBeUndefined();
      expect(refreshCookie.domain).toBeUndefined();
    });

    it('is idempotent: with a session, and again after it → 204 both times', async () => {
      const { accessToken, refreshToken } = await loggedInUser();

      const first = await logout({
        access_token: accessToken,
        refresh_token: refreshToken,
      });
      const second = await logout();

      expect(first.statusCode).toBe(204);
      expect(second.statusCode).toBe(204);
    });
  });
});
