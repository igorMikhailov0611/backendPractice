import { randomUUID } from 'node:crypto';

import { Controller, Get } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '@/modules/auth/types/authenticated-user';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { grantPermission } from './e2e/rbac';

/**
 * No real protected endpoint exists yet (plan step 7), so this test-only controller stands in
 * for one. It declares a pair (an undeclared route is 503 since RBAC Step 2), so the global
 * AccessTokenGuard protects it, and PermissionGuard requires users@read (since RBAC Step 4).
 */
@Controller('e2e-protected')
class ProtectedProbeController {
  @Get('me')
  @RequirePermission('users', 'read')
  me(@CurrentUser() user: AuthenticatedUser): AuthenticatedUser {
    return user;
  }
}

describe('Global AccessTokenGuard (e2e)', () => {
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

  /** Registers an active user, logs in, returns the user id and both cookie values. */
  async function loggedInUser() {
    const email = `guard-${randomUUID()}@example.com`;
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

  const probe = (cookies: Record<string, string> = {}, headers = {}) =>
    app.inject({
      method: 'GET',
      url: '/e2e-protected/me',
      cookies,
      headers,
    });

  const INVALID_SESSION = {
    statusCode: 401,
    code: 'invalid_session',
    message: 'Authentication required',
  };

  it('a valid access cookie reaches the handler with the right user', async () => {
    const { userId, accessToken } = await loggedInUser();

    const res = await probe({ access_token: accessToken });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ userId });
  });

  it('no cookie → 401 invalid_session', async () => {
    const res = await probe();

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual(INVALID_SESSION);
  });

  it('the token in an Authorization header instead of the cookie → 401', async () => {
    const { accessToken } = await loggedInUser();

    const res = await probe({}, { authorization: `Bearer ${accessToken}` });

    expect(res.statusCode).toBe(401);
  });

  it('the refresh token used as the access cookie → 401', async () => {
    const { refreshToken } = await loggedInUser();

    const res = await probe({ access_token: refreshToken });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual(INVALID_SESSION);
  });

  it('a tampered token → 401', async () => {
    const { accessToken } = await loggedInUser();
    const [header, payload, signature] = accessToken.split('.');
    const flipped = signature[0] === 'A' ? 'B' : 'A';

    const res = await probe({
      access_token: `${header}.${payload}.${flipped}${signature.slice(1)}`,
    });

    expect(res.statusCode).toBe(401);
  });

  it('blocking the user takes effect on the next request, while the token is still valid', async () => {
    const { userId, accessToken } = await loggedInUser();
    expect((await probe({ access_token: accessToken })).statusCode).toBe(200);

    await db.query(`UPDATE users SET status = 'blocked' WHERE id = $1`, [
      userId,
    ]);
    const res = await probe({ access_token: accessToken });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual(INVALID_SESSION);
  });

  it('a deleted user row → 401', async () => {
    const { userId, accessToken } = await loggedInUser();
    await db.query(`DELETE FROM users WHERE id = $1`, [userId]);

    expect((await probe({ access_token: accessToken })).statusCode).toBe(401);
  });

  describe('@Public() routes still work without a session', () => {
    it('GET /health', async () => {
      const res = await app.inject({ method: 'GET', url: '/health' });

      expect(res.statusCode).toBe(200);
    });

    it('POST /auth/login reaches the handler (401 invalid_credentials, not invalid_session)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: 'nobody@example.com', password: 'x' },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json<{ code: string }>().code).toBe('invalid_credentials');
    });
  });
});
