import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

/**
 * Per-user limits on `GET /users/{id}` + `/photo` over HTTP (viewing doc 1.6, plan Step 7), with the
 * limits lowered through `overrideConfig` (the guard reads them per request). Every test registers
 * fresh users, so the in-memory buckets of earlier tests (keyed by user id) never interfere.
 */
describe('Profile rate limit (e2e, viewing Step 7)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let admin: { id: string; token: string };
  let plain: { id: string; token: string };

  const SELF = 3;
  const FOREIGN = 2;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
  });
  afterAll(async () => {
    await app.close();
  });

  const PASSWORD = 'correct horse 42';

  async function registerAndLogin(): Promise<{ id: string; token: string }> {
    const email = `limit-${randomUUID()}@example.com`;
    const reg = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email, password: PASSWORD },
    });
    expect(reg.statusCode).toBe(201);
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: PASSWORD },
    });
    expect(login.statusCode).toBe(204);
    return {
      id: reg.json<{ id: string }>().id,
      token: login.cookies.find((c) => c.name === 'access_token')!.value,
    };
  }

  beforeEach(async () => {
    await resetDatabase(app);
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
      PROFILE_RATE_LIMIT_SELF: String(SELF),
      PROFILE_RATE_LIMIT_FOREIGN: String(FOREIGN),
    });
    admin = await registerAndLogin();
    plain = await registerAndLogin();
    await seedRbac(app, admin.id);
  });
  afterEach(() => jest.restoreAllMocks());

  const get = (token: string, url: string) =>
    app.inject({ method: 'GET', url, cookies: { access_token: token } });

  const statuses = async (token: string, urls: string[]) => {
    const codes: number[] = [];
    for (const url of urls) codes.push((await get(token, url)).statusCode);
    return codes;
  };

  it('own profile: SELF requests pass, the next one → 429 rate_limit_exceeded + Retry-After', async () => {
    const urls = Array<string>(SELF).fill(`/users/${plain.id}`);
    expect(await statuses(plain.token, urls)).toEqual([200, 200, 200]);

    const res = await get(plain.token, `/users/${plain.id}`);

    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({
      code: 'rate_limit_exceeded',
      retryAfterSeconds: expect.any(Number) as number,
    });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('profile and photo share the budget (one limit per user, not per endpoint)', async () => {
    const codes = await statuses(plain.token, [
      `/users/${plain.id}`,
      `/users/${plain.id}/photo`, // 404: no photo, still counted
      `/users/${plain.id}`,
      `/users/${plain.id}/photo`,
    ]);

    expect(codes).toEqual([200, 404, 200, 429]);
  });

  it('foreign ids: FOREIGN requests across DIFFERENT ids, then 429 (anti-scraping)', async () => {
    const codes = await statuses(admin.token, [
      `/users/${plain.id}`,
      `/users/${randomUUID()}`, // 404, counted
      `/users/${randomUUID()}`,
    ]);

    expect(codes).toEqual([200, 404, 429]);
  });

  it('a blocked foreign bucket leaves the own profile readable', async () => {
    await statuses(admin.token, [
      `/users/${plain.id}`,
      `/users/${plain.id}`,
      `/users/${plain.id}`,
    ]);

    expect((await get(admin.token, `/users/${admin.id}`)).statusCode).toBe(200);
  });

  it('one user being limited does not limit another', async () => {
    await statuses(
      admin.token,
      Array<string>(SELF + 1).fill(`/users/${admin.id}`),
    );

    expect((await get(plain.token, `/users/${plain.id}`)).statusCode).toBe(200);
  });

  it('a caller without users@read gets 403 and spends NO budget (route guard runs after the permission check)', async () => {
    await db.transaction(async (m) => {
      await m.query('DELETE FROM user_roles WHERE user_id = $1', [plain.id]);
      await m.query(
        'UPDATE rbac_policy_state SET version = version + 1 WHERE id = 1',
      );
    });

    const codes = await statuses(
      plain.token,
      Array<string>(SELF + 2).fill(`/users/${plain.id}`),
    );

    expect(codes.every((c) => c === 403)).toBe(true);
  });

  it('a bad-format id (400) still counts: the guard runs before the pipe', async () => {
    const codes = await statuses(admin.token, [
      '/users/bad.id',
      '/users/bad.id',
      '/users/bad.id',
    ]);

    expect(codes).toEqual([400, 400, 429]);
  });

  describe('write budgets (update doc 1.6, update Step A11)', () => {
    const write = (
      method: 'PATCH' | 'PUT' | 'DELETE',
      url: string,
      payload?: object,
    ) =>
      app.inject({
        method,
        url,
        cookies: { access_token: plain.token },
        ...(payload ? { payload } : {}),
      });

    it('PATCH + photo PUT/DELETE share one hourly budget; the next write → 429 (Retry-After ≈ 1 h); reads are unaffected', async () => {
      overrideConfig(app, { PROFILE_WRITE_RATE_LIMIT: '3' });

      const codes = [
        (await write('PATCH', `/users/${plain.id}`, { displayName: 'A' }))
          .statusCode,
        (await write('DELETE', `/users/${plain.id}/photo`)).statusCode,
        // Not multipart → 415 from the handler, but the guard already counted it.
        (await write('PUT', `/users/${plain.id}/photo`, { file: 'x' }))
          .statusCode,
      ];
      expect(codes).toEqual([200, 204, 415]);

      const blocked = await write('PATCH', `/users/${plain.id}`, {
        displayName: 'B',
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json<{ code: string }>().code).toBe('rate_limit_exceeded');
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(3500);
      expect((await get(plain.token, `/users/${plain.id}`)).statusCode).toBe(
        200,
      );
    });

    it('email-change initiate + resend: EMAIL_CHANGE_RATE_LIMIT messages per hour, then 429', async () => {
      overrideConfig(app, { EMAIL_CHANGE_RATE_LIMIT: '2' });
      const start = () =>
        app.inject({
          method: 'POST',
          url: `/users/${plain.id}/email-change`,
          cookies: { access_token: plain.token },
          payload: { newEmail: `limit-new-${randomUUID()}@example.com` },
        });

      const first = await start();
      expect(first.statusCode).toBe(202);
      const { challengeId } = first.json<{ challengeId: string }>();
      await db.query(
        `UPDATE email_change_challenges SET last_sent_at = now() - interval '2 minutes' WHERE id = $1`,
        [challengeId],
      );
      const resend = await app.inject({
        method: 'POST',
        url: `/users/${plain.id}/email-change/resend`,
        cookies: { access_token: plain.token },
        payload: { challengeId },
      });
      expect(resend.statusCode).toBe(202);

      const third = await start();
      expect(third.statusCode).toBe(429);
      // The hourly guard, not the 60 s pause (which was moved out of the way above).
      expect(Number(third.headers['retry-after'])).toBeGreaterThan(60);
    });
  });
});
