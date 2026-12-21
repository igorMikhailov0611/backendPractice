import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

/**
 * `GET /users/{userId}` over HTTP against real Postgres (viewing doc 1.3.1, viewing plan Step 4).
 * Each test: two active users, bootstrap → `admin` (users: all actions, incl. read_any) and a plain
 * `user` (users: read, update, delete — no read_any).
 */
describe('GET /users/{userId} (e2e, viewing Step 4)', () => {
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
    await seedRbac(app, admin.id);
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

    it('own id in UPPER case → "someone else" (compared without conversion) → 403 for a plain user', async () => {
      const res = await get(plain.token, plain.id.toUpperCase());

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'permission_denied' });
    });

    it('a target with photo_key → absolute photoUrl from PUBLIC_API_BASE_URL, no key in the body', async () => {
      await db.query('UPDATE users SET photo_key = $1 WHERE id = $2', [
        `users/${plain.id}/secret-key.webp`,
        plain.id,
      ]);

      const res = await get(plain.token, plain.id);

      expect(res.statusCode).toBe(200);
      expect(res.json<{ photoUrl: string }>().photoUrl).toMatch(
        new RegExp(`^https?://[^/]+.*/users/${plain.id}/photo$`),
      );
      expect(res.body).not.toContain('secret-key');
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
      ['a valid-format non-uuid', 'bad'],
    ] as const)(
      'plain user, %s → 403 permission_denied (same answer for all)',
      async (_label, target) => {
        const id = {
          existing: admin.id,
          ghost: randomUUID(),
          bad: 'not_a-uuid',
        }[target];

        const res = await get(plain.token, id);

        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ code: 'permission_denied' });
      },
    );

    it('plain user: an existing id and a made-up one are INDISTINGUISHABLE (anti-enumeration)', async () => {
      const existing = await get(plain.token, admin.id);
      const ghost = await get(plain.token, randomUUID());

      // Pin the status: two identical 500s must not pass as "indistinguishable".
      expect(existing.statusCode).toBe(403);
      expect(ghost.statusCode).toBe(403);
      expect(existing.json()).toMatchObject({ code: 'permission_denied' });
      // The raw body, not the parsed one: a different key order or whitespace is a signal too.
      expect(ghost.body).toBe(existing.body);
      // Only headers that depend on the response; `date` etc. differ for unrelated reasons.
      for (const header of ['content-type', 'content-length', 'retry-after']) {
        expect(ghost.headers[header]).toBe(existing.headers[header]);
      }
    });

    it('a user with no roles and a bad-format id → 403, not 400 (guards run before pipes)', async () => {
      await stripRoles(plain.id);

      const res = await get(plain.token, 'bad.id');

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'permission_denied' });
    });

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

    it('a valid-format non-uuid → 404 not_found (no 500 from Postgres)', async () => {
      const res = await get(admin.token, 'not_a-uuid');

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ code: 'not_found' });
    });

    it('an UPPERCASE uuid of an existing user → 200 for read_any (Postgres compares uuids by value)', async () => {
      const res = await get(admin.token, plain.id.toUpperCase());

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: plain.id });
    });
  });

  /**
   * Viewing doc 1.2: every status of the TARGET is viewable (only the CALLER must be active, see
   * access-token.e2e-spec.ts). `photoUrl` follows `isPhotoVisible`: null for deleting/deleted even
   * when the row still holds a key, because the photo endpoint answers 404 for them.
   */
  describe('target status (viewing Step 9 matrix)', () => {
    it.each([
      ['pending', true],
      ['active', true],
      ['blocked', true],
      ['deleting', false],
      ['deleted', false],
    ] as const)(
      'admin reads a %s user → 200 with that status, photoUrl present: %s',
      async (status, hasPhotoUrl) => {
        await db.query(
          'UPDATE users SET status = $1, photo_key = $2 WHERE id = $3',
          [status, `users/${plain.id}/secret-key.webp`, plain.id],
        );

        const res = await get(admin.token, plain.id);

        expect(res.statusCode).toBe(200);
        const body = res.json<{ status: string; photoUrl: string | null }>();
        expect(body.status).toBe(status);
        if (hasPhotoUrl) {
          expect(body.photoUrl).toMatch(/\/users\/.+\/photo$/);
        } else {
          expect(body.photoUrl).toBeNull();
        }
        expect(res.body).not.toContain('secret-key');
      },
    );
  });

  describe('long ids reach the handler (Fastify maxParamLength > 128)', () => {
    const LONGEST = 'a'.repeat(128);

    it('a valid 128-char id, admin → 404 from the handler (not the router)', async () => {
      const res = await get(admin.token, LONGEST);

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ code: 'not_found' });
    });

    it('a valid 128-char id, plain user → 403: proves guards and ownership ran', async () => {
      const res = await get(plain.token, LONGEST);

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'permission_denied' });
    });
  });

  describe('format (400), after users@read, for anyone', () => {
    it.each([
      ['a dot', 'bad.id'],
      ['129 characters', 'a'.repeat(129)],
      ['a percent-encoded space', 'a%20b'],
      ['a non-ASCII letter', encodeURIComponent('usér')],
    ])('%s → 400 bad_request', async (_label, id) => {
      for (const caller of [plain, admin]) {
        const res = await get(caller.token, id);

        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: 'bad_request' });
      }
    });
  });
});
