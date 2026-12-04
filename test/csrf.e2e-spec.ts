import { Controller, HttpCode, Post } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';

import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';

import { createE2eApp, resetDatabase } from './e2e/app';

/** Test-only protected POST route (a pair, no @Public()), to check the guard order. */
@Controller('e2e-csrf-probe')
class ProtectedPostProbeController {
  @Post()
  @RequirePermission('users', 'update')
  @HttpCode(204)
  mutate(): void {}
}

/** Must match TRUSTED_ORIGINS in test/e2e/test-env.ts. */
const TRUSTED = 'https://app.e2e.test';
const EVIL = 'https://evil.e2e.test';
const CSRF_REJECTED = {
  statusCode: 403,
  code: 'csrf_rejected',
  message: 'Cross-site request rejected',
};

describe('Global CsrfGuard (e2e)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await createE2eApp({ controllers: [ProtectedPostProbeController] });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetDatabase(app);
  });

  const logout = (headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/auth/logout', headers });

  it('an evil origin → 403 csrf_rejected, no Set-Cookie (even with the header)', async () => {
    const res = await logout({ origin: EVIL, 'x-csrf-protection': '1' });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(CSRF_REJECTED);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('the trusted origin WITHOUT X-CSRF-Protection → 403', async () => {
    const res = await logout({ origin: TRUSTED });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(CSRF_REJECTED);
  });

  it('the trusted origin WITH X-CSRF-Protection: 1 → 204', async () => {
    const res = await logout({ origin: TRUSTED, 'x-csrf-protection': '1' });

    expect(res.statusCode).toBe(204);
  });

  it('no Origin (curl, server-to-server) → 204', async () => {
    expect((await logout()).statusCode).toBe(204);
  });

  it('same origin as the API (Origin = scheme + Host) → 204 without the header', async () => {
    const res = await logout({
      host: 'api.e2e.test',
      origin: 'http://api.e2e.test',
    });

    expect(res.statusCode).toBe(204);
  });

  it('public routes are covered too: login from an evil origin → 403 before any credential check', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { origin: EVIL },
      payload: { email: 'nobody@example.com', password: 'x' },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(CSRF_REJECTED);
  });

  it('GET is never CSRF-checked: GET /health from an evil origin → 200', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: EVIL },
    });

    expect(res.statusCode).toBe(200);
  });

  it('order: on a protected route without a session, the JWT check answers first → 401, not 403', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/e2e-csrf-probe',
      headers: { origin: EVIL },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json<{ code: string }>().code).toBe('invalid_session');
  });
});
