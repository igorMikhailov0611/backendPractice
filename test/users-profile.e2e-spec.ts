import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { RbacBootstrapService } from '@/modules/rbac/rbac-bootstrap.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';

/**
 * `GET /users/{userId}` over HTTP against real Postgres (plan Step 12, spec §4, authorization 1.3.4).
 * Each test: two active users, bootstrap → `admin` (users: all actions, incl. read_any) and a plain
 * `user` (users: read, update, delete — no read_any).
 */
describe('GET /users/{userId} (e2e, RBAC Step 12)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let admin: { id: string; token: string };
  let plain: { id: string; token: string };

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
  });
  afterAll(async () => {
    await app.close();
  });

  const PASSWORD = 'correct horse 42';

  async function registerAndLogin(): Promise<{ id: string; token: string }> {
    const email = `profile-${randomUUID()}@example.com`;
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
    const flags = {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    };
    overrideConfig(app, flags);
    admin = await registerAndLogin();
    plain = await registerAndLogin();
    jest.restoreAllMocks();
    overrideConfig(app, { ...flags, RBAC_BOOTSTRAP_ADMIN_USER_ID: admin.id });
    await expect(app.get(RbacBootstrapService).run()).resolves.toMatchObject({
      run: true,
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const get = (token: string | null, userId: string) =>
    app.inject({
      method: 'GET',
      url: `/users/${userId}`,
      cookies: token ? { access_token: token } : {},
    });

  /** Takes every role away (same SQL shape as the admin API: links + version in one go). */
  const stripRoles = async (userId: string) => {
    await db.transaction(async (m) => {
      await m.query('DELETE FROM user_roles WHERE user_id = $1', [userId]);
      await m.query(
        'UPDATE rbac_policy_state SET version = version + 1 WHERE id = 1',
      );
    });
  };

  describe('allowed', () => {
    it('own profile → 200, exactly the 7 SafeProfile fields', async () => {
      const res = await get(plain.token, plain.id);

      expect(res.statusCode).toBe(200);
      const body = res.json<Record<string, unknown>>();
      expect(Object.keys(body).sort((a, b) => a.localeCompare(b))).toEqual([
        'createdAt',
        'displayName',
        'email',
        'id',
        'photoUrl',
        'status',
        'updatedAt',
      ]);
      expect(body).toMatchObject({
        id: plain.id,
        status: 'active',
        displayName: null,
        photoUrl: null,
      });
      expect(res.body).not.toContain('argon2');
    });

    it('own id in UPPER case → still "own", 200', async () => {
      const res = await get(plain.token, plain.id.toUpperCase());

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: plain.id });
    });

    it("admin (users@read_any) → someone else's profile, 200", async () => {
      const res = await get(admin.token, plain.id);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: plain.id });
    });
  });

  describe('denied before any lookup', () => {
    it('no cookie → 401 invalid_session', async () => {
      const res = await get(null, plain.id);

      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: 'invalid_session' });
    });

    it.each([
      ['an existing user', 'existing'],
      ['a made-up id', 'ghost'],
      ['a non-uuid', 'bad'],
    ] as const)(
      'plain user, %s → 403 ownership_denied (same answer for all)',
      async (_label, target) => {
        const id = {
          existing: admin.id,
          ghost: randomUUID(),
          bad: 'not-a-uuid',
        }[target];

        const res = await get(plain.token, id);

        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ code: 'ownership_denied' });
      },
    );

    it('a user with no roles and a made-up id → 403 permission_denied, not 404', async () => {
      await stripRoles(plain.id);

      const res = await get(plain.token, randomUUID());

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'permission_denied' });
    });

    it('a user with no roles → 403 even on their own profile', async () => {
      await stripRoles(plain.id);

      const res = await get(plain.token, plain.id);

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'permission_denied' });
    });
  });

  describe('admin errors (only callers allowed to look see them)', () => {
    it('a made-up id → 404 not_found', async () => {
      const res = await get(admin.token, randomUUID());

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ code: 'not_found' });
    });

    it('a non-uuid → 400 bad_request', async () => {
      const res = await get(admin.token, 'not-a-uuid');

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad_request' });
    });
  });
});
