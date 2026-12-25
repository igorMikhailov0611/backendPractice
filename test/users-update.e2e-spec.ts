import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

/**
 * `PATCH /users/{userId}` over HTTP against real Postgres (update doc 1.3.1, update plan Steps A4–A5). Each test: bootstrap → `admin` (users: every action, incl. update_any) and a
 * plain `user` (users: read, update, delete — no update_any).
 */
describe('PATCH /users/{userId} (e2e, update Steps A4–A5)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let admin: { id: string; token: string };
  let plain: { id: string; token: string };
  let adminRoleId: string;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
  });
  afterAll(async () => {
    await app.close();
  });

  const PASSWORD = 'correct horse 42';

  async function registerAndLogin(): Promise<{ id: string; token: string }> {
    const email = `update-${randomUUID()}@example.com`;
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
    });
    admin = await registerAndLogin();
    plain = await registerAndLogin();
    ({ adminRoleId } = await seedRbac(app, admin.id));
  });
  afterEach(() => jest.restoreAllMocks());

  /** `app.inject` sends no Origin header → same-origin for CsrfGuard, like curl. */
  const patch = (token: string | null, userId: string, payload: unknown) =>
    app.inject({
      method: 'PATCH',
      url: `/users/${userId}`,
      cookies: token ? { access_token: token } : {},
      ...(payload === undefined
        ? {}
        : typeof payload === 'string'
          ? { payload, headers: { 'content-type': 'application/json' } }
          : { payload: payload as object }),
    });

  const dbRow = async (id: string) =>
    (
      await db.query<{ display_name: string | null; updated_at: Date }[]>(
        'SELECT display_name, updated_at FROM users WHERE id = $1',
        [id],
      )
    )[0];

  describe('Self', () => {
    it('sets displayName → 200 safe profile, updatedAt moves', async () => {
      const before = await dbRow(plain.id);
      const res = await patch(plain.token, plain.id, {
        displayName: 'Ada Lovelace',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<Record<string, unknown>>();
      expect(Object.keys(body).sort()).toEqual(
        [
          'createdAt',
          'displayName',
          'email',
          'id',
          'photoUrl',
          'status',
          'updatedAt',
        ].sort(),
      );
      expect(body.displayName).toBe('Ada Lovelace');
      expect(new Date(body.updatedAt as string).getTime()).toBeGreaterThan(
        before.updated_at.getTime(),
      );
    });

    it('stores the trimmed NFC form', async () => {
      const res = await patch(plain.token, plain.id, {
        displayName: '  Cafe\u0301  ',
      });

      expect(res.statusCode).toBe(200);
      expect((await dbRow(plain.id)).display_name).toBe('Caf\u00E9');
    });

    it('null clears the name', async () => {
      await patch(plain.token, plain.id, { displayName: 'Ada' });
      const res = await patch(plain.token, plain.id, { displayName: null });

      expect(res.statusCode).toBe(200);
      expect(res.json<{ displayName: unknown }>().displayName).toBeNull();
      expect((await dbRow(plain.id)).display_name).toBeNull();
    });

    it('the same value (after normalization) → 200, updatedAt unchanged', async () => {
      await patch(plain.token, plain.id, { displayName: 'Ada' });
      const before = await dbRow(plain.id);

      const res = await patch(plain.token, plain.id, { displayName: ' Ada ' });

      expect(res.statusCode).toBe(200);
      expect(res.json<{ updatedAt: string }>().updatedAt).toBe(
        before.updated_at.toISOString(),
      );
    });

    it('80 emoji (80 code points) is accepted', async () => {
      const res = await patch(plain.token, plain.id, {
        displayName: '😀'.repeat(80),
      });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('400 bad_request (before any lookup, nothing written)', () => {
    it.each([
      ['an empty object', {}],
      ['an unknown field', { displayName: 'A', id: randomUUID() }],
      ['a read-only field', { photoUrl: 'x' }],
      ['a secret field', { password: 'x' }],
      ['an empty string', { displayName: '' }],
      ['whitespace only', { displayName: '   ' }],
      ['81 characters', { displayName: 'a'.repeat(81) }],
      ['a control character', { displayName: 'A\u0007B' }],
      ['a number', { displayName: 42 }],
    ])('%s', async (_, payload) => {
      const res = await patch(plain.token, plain.id, payload);

      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('bad_request');
      expect((await dbRow(plain.id)).display_name).toBeNull();
    });

    it.each([
      ['a repeated key', '{"displayName":"A","displayName":"B"}'],
      [
        'a repeated key written with an escape',
        '{"displayName":"A","display\\u004eame":"B"}',
      ],
      ['an array', '[{"displayName":"A"}]'],
      ['a string', '"A"'],
      ['null', 'null'],
      ['broken JSON', '{"displayName":'],
    ])('raw body: %s', async (_, raw) => {
      const res = await patch(plain.token, plain.id, raw);

      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('bad_request');
      expect((await dbRow(plain.id)).display_name).toBeNull();
    });

    it('no body at all', async () => {
      const res = await patch(plain.token, plain.id, undefined);

      expect(res.statusCode).toBe(400);
    });

    it('a malformed userId', async () => {
      const res = await patch(plain.token, 'bad id!', { displayName: 'A' });

      expect(res.statusCode).toBe(400);
    });
  });

  describe('foreign target', () => {
    it('without users@update_any → 403, nothing written', async () => {
      const res = await patch(plain.token, admin.id, { displayName: 'Hacked' });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ code: string }>().code).toBe('permission_denied');
      expect((await dbRow(admin.id)).display_name).toBeNull();
    });

    it('without update_any, an unknown id is the same 403 (no enumeration)', async () => {
      const res = await patch(plain.token, randomUUID(), { displayName: 'A' });

      expect(res.statusCode).toBe(403);
    });

    it('with users@update_any → 200', async () => {
      const res = await patch(admin.token, plain.id, {
        displayName: 'Renamed',
      });

      expect(res.statusCode).toBe(200);
      expect((await dbRow(plain.id)).display_name).toBe('Renamed');
    });

    it('with update_any: an unknown UUID → 404', async () => {
      const res = await patch(admin.token, randomUUID(), { displayName: 'A' });

      expect(res.statusCode).toBe(404);
      expect(res.json<{ code: string }>().code).toBe('not_found');
    });

    it('with update_any: a valid-format non-UUID → 404 (no DB error)', async () => {
      const res = await patch(admin.token, 'not-a-uuid', { displayName: 'A' });

      expect(res.statusCode).toBe(404);
    });
  });

  describe('target status (admin, doc 1.3.1 step 7)', () => {
    const setStatus = (id: string, status: string) =>
      db.query('UPDATE users SET status = $2 WHERE id = $1', [id, status]);

    it('blocked → still editable (200)', async () => {
      await setStatus(plain.id, 'blocked');

      const res = await patch(admin.token, plain.id, { displayName: 'A' });

      expect(res.statusCode).toBe(200);
      expect(res.json<{ status: string }>().status).toBe('blocked');
    });

    it.each(['pending', 'deleting', 'deleted'])(
      '%s → 409 conflict, nothing written',
      async (status) => {
        await setStatus(plain.id, status);

        const res = await patch(admin.token, plain.id, { displayName: 'A' });

        expect(res.statusCode).toBe(409);
        expect(res.json<{ code: string }>().code).toBe('conflict');
        expect((await dbRow(plain.id)).display_name).toBeNull();
      },
    );
  });

  describe('access chain', () => {
    it('no cookie → 401', async () => {
      const res = await patch(null, plain.id, { displayName: 'A' });

      expect(res.statusCode).toBe(401);
    });

    it('without users@update → 403 before the body is looked at', async () => {
      await db.transaction(async (m) => {
        await m.query('DELETE FROM user_roles WHERE user_id = $1', [plain.id]);
        await m.query(
          'UPDATE rbac_policy_state SET version = version + 1 WHERE id = 1',
        );
      });

      const res = await patch(
        plain.token,
        plain.id,
        '{"displayName":"A","displayName":"B"}',
      );

      expect(res.statusCode).toBe(403);
    });
  });

  it('PATCH does not spend the per-user READ budget', async () => {
    overrideConfig(app, { PROFILE_RATE_LIMIT_SELF: '2' });

    for (let i = 0; i < 3; i++) {
      await patch(plain.token, plain.id, { displayName: `A${i}` });
    }
    const read = await app.inject({
      method: 'GET',
      url: `/users/${plain.id}`,
      cookies: { access_token: plain.token },
    });

    expect(read.statusCode).toBe(200);
  });

  // ───────────────────────────── Step A5: admin email + status ─────────────────────────────

  const userRow = async (id: string) =>
    (
      await db.query<{ email: string; status: string; updated_at: Date }[]>(
        'SELECT email, status, updated_at FROM users WHERE id = $1',
        [id],
      )
    )[0];

  /** A live email-change challenge for `userId`, straight in SQL (initiation arrives in A6). */
  const liveEmailChallenge = async (userId: string): Promise<string> =>
    (
      await db.query<{ id: string }[]>(
        `INSERT INTO email_change_challenges (user_id, new_email, method, secret_hash, last_sent_at)
         VALUES ($1, $2, 'otp', $3, now()) RETURNING id`,
        [userId, `pending-${randomUUID()}@example.com`, 'a'.repeat(64)],
      )
    )[0].id;

  /** A live login challenge for `userId` (a login waiting for its second factor). */
  const liveLoginChallenge = async (userId: string): Promise<string> =>
    (
      await db.query<{ id: string }[]>(
        `INSERT INTO login_challenges (user_id, method, secret_hash, last_sent_at)
         VALUES ($1, 'otp', $2, now()) RETURNING id`,
        [userId, 'b'.repeat(64)],
      )
    )[0].id;

  const consumedReason = async (table: string, id: string) =>
    (
      await db.query<{ consumed_reason: string | null }[]>(
        `SELECT consumed_reason FROM ${table} WHERE id = $1`,
        [id],
      )
    )[0].consumed_reason;

  /** Gives `userId` the bootstrap `admin` role too (rbac@manage), bumping the policy version. */
  const makeAdmin = (userId: string) =>
    db.transaction(async (m) => {
      await m.query(
        'INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)',
        [userId, adminRoleId],
      );
      await m.query(
        'UPDATE rbac_policy_state SET version = version + 1 WHERE id = 1',
      );
    });

  describe('email / status need users@update_any even on the own id (doc 1.3.1 step 5)', () => {
    it.each([
      ['email', { email: 'mine@example.com' }],
      ['status', { status: 'active' }],
      ['displayName + email', { displayName: 'A', email: 'mine@example.com' }],
    ])('plain user, own id, %s → 403, nothing written', async (_, payload) => {
      const before = await userRow(plain.id);

      const res = await patch(plain.token, plain.id, payload);

      expect(res.statusCode).toBe(403);
      expect(res.json<{ code: string }>().code).toBe('permission_denied');
      expect(await userRow(plain.id)).toEqual(before);
      expect((await dbRow(plain.id)).display_name).toBeNull();
    });

    it('admin may change their own email', async () => {
      const res = await patch(admin.token, admin.id, {
        email: 'boss@example.com',
      });

      expect(res.statusCode).toBe(200);
      expect((await userRow(admin.id)).email).toBe('boss@example.com');
    });
  });

  describe('admin email (doc 1.3.1 steps 10–11)', () => {
    it('normalized (trim + lowercase, +tag kept) → 200 with the new email', async () => {
      const res = await patch(admin.token, plain.id, {
        email: '  New.User+Tag@Example.COM ',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json<{ email: string }>().email).toBe(
        'new.user+tag@example.com',
      );
      expect((await userRow(plain.id)).email).toBe('new.user+tag@example.com');
    });

    it('the user can log in with the new email right away', async () => {
      await patch(admin.token, plain.id, { email: 'moved@example.com' });

      const login = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: 'moved@example.com', password: PASSWORD },
      });

      expect(login.statusCode).toBe(204);
    });

    it('the current address in another case → 200 no-op, updatedAt unchanged', async () => {
      const before = await userRow(plain.id);

      const res = await patch(admin.token, plain.id, {
        email: ` ${before.email.toUpperCase()} `,
      });

      expect(res.statusCode).toBe(200);
      expect(res.json<{ updatedAt: string }>().updatedAt).toBe(
        before.updated_at.toISOString(),
      );
    });

    it("another user's address → 409, nothing changed (display name rolled back too)", async () => {
      const before = await userRow(plain.id);
      const taken = (await userRow(admin.id)).email;

      const res = await patch(admin.token, plain.id, {
        displayName: 'Changed',
        email: taken,
      });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('conflict');
      expect(await userRow(plain.id)).toEqual(before);
      expect((await dbRow(plain.id)).display_name).toBeNull();
    });

    it('consumes the target’s live email-change challenge as admin_override', async () => {
      const challengeId = await liveEmailChallenge(plain.id);

      const res = await patch(admin.token, plain.id, {
        email: 'override@example.com',
      });

      expect(res.statusCode).toBe(200);
      expect(await consumedReason('email_change_challenges', challengeId)).toBe(
        'admin_override',
      );
    });

    it('a no-op email leaves the live challenge alone', async () => {
      const challengeId = await liveEmailChallenge(plain.id);

      await patch(admin.token, plain.id, {
        email: (await userRow(plain.id)).email,
      });

      expect(
        await consumedReason('email_change_challenges', challengeId),
      ).toBeNull();
    });

    it('race: two admins give two users the same address at once → one 200, one 409', async () => {
      const third = await registerAndLogin();
      const address = `race-${randomUUID()}@example.com`;

      const results = await Promise.all([
        patch(admin.token, plain.id, { email: address }),
        patch(admin.token, third.id, { email: address }),
      ]);

      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      const holders = await db.query<{ id: string }[]>(
        'SELECT id FROM users WHERE email = $1',
        [address],
      );
      expect(holders).toHaveLength(1);
    });

    it.each([
      ['null', { email: null }],
      ['not an email', { email: 'not-an-email' }],
      ['a number', { email: 42 }],
      ['255 characters', { email: `${'a'.repeat(243)}@example.com` }],
    ])('%s → 400', async (_, payload) => {
      const res = await patch(admin.token, plain.id, payload);

      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('bad_request');
    });
  });

  describe('admin status (doc 1.3.1 steps 6, 9, 12)', () => {
    it.each([
      ['null', { status: null }],
      ['pending', { status: 'pending' }],
      ['deleting', { status: 'deleting' }],
      ['deleted', { status: 'deleted' }],
      ['unknown', { status: 'banned' }],
    ])('%s → 400', async (_, payload) => {
      const res = await patch(admin.token, plain.id, payload);

      expect(res.statusCode).toBe(400);
    });

    it('active → blocked: 200, the user is locked out at once, pending challenges die', async () => {
      const login = await liveLoginChallenge(plain.id);
      const email = await liveEmailChallenge(plain.id);

      const res = await patch(admin.token, plain.id, { status: 'blocked' });

      expect(res.statusCode).toBe(200);
      expect(res.json<{ status: string }>().status).toBe('blocked');
      expect(await consumedReason('login_challenges', login)).toBe(
        'user_inactive',
      );
      expect(await consumedReason('email_change_challenges', email)).toBe(
        'user_inactive',
      );
      // The access check re-reads the status on every request: the old JWT stops working.
      const after = await app.inject({
        method: 'GET',
        url: `/users/${plain.id}`,
        cookies: { access_token: plain.token },
      });
      expect(after.statusCode).toBe(401);
    });

    it('blocked → active: 200, the user can log in again', async () => {
      await patch(admin.token, plain.id, { status: 'blocked' });

      const res = await patch(admin.token, plain.id, { status: 'active' });

      expect(res.statusCode).toBe(200);
      expect((await userRow(plain.id)).status).toBe('active');
    });

    it('blocking an already blocked user → 200 no-op, updatedAt unchanged', async () => {
      await patch(admin.token, plain.id, { status: 'blocked' });
      const before = await userRow(plain.id);

      const res = await patch(admin.token, plain.id, { status: 'blocked' });

      expect(res.statusCode).toBe(200);
      expect(await userRow(plain.id)).toEqual(before);
    });

    it('email + block in one request: the email challenge gets the more specific admin_override', async () => {
      const email = await liveEmailChallenge(plain.id);

      const res = await patch(admin.token, plain.id, {
        email: 'both@example.com',
        status: 'blocked',
      });

      expect(res.statusCode).toBe(200);
      expect(await consumedReason('email_change_challenges', email)).toBe(
        'admin_override',
      );
    });

    describe('the last active rbac@manage holder (doc 1.3.1 step 9)', () => {
      it('the only admin blocking themselves → 409, status and challenges unchanged', async () => {
        const login = await liveLoginChallenge(admin.id);
        const email = await liveEmailChallenge(admin.id);

        const res = await patch(admin.token, admin.id, { status: 'blocked' });

        expect(res.statusCode).toBe(409);
        expect(res.json<{ code: string }>().code).toBe('conflict');
        expect((await userRow(admin.id)).status).toBe('active');
        expect(await consumedReason('login_challenges', login)).toBeNull();
        expect(
          await consumedReason('email_change_challenges', email),
        ).toBeNull();
      });

      it('with two admins, one may block the other; the survivor then cannot block themselves', async () => {
        await makeAdmin(plain.id);

        const first = await patch(admin.token, plain.id, {
          status: 'blocked',
        });
        expect(first.statusCode).toBe(200);

        // `plain` still holds the admin role, but a blocked holder does not count.
        const second = await patch(admin.token, admin.id, {
          status: 'blocked',
        });
        expect(second.statusCode).toBe(409);
        expect((await userRow(admin.id)).status).toBe('active');
      });

      it('race: two admins block each other at once → exactly one wins', async () => {
        await makeAdmin(plain.id);

        const results = await Promise.all([
          patch(admin.token, plain.id, { status: 'blocked' }),
          patch(plain.token, admin.id, { status: 'blocked' }),
        ]);

        // The policy lock serializes them: the second sees the first one's block and the invariant fails.
        // The loser may also be refused at the door (401: its own account was just blocked).
        const codes = results.map((r) => r.statusCode).sort();
        expect(codes[0]).toBe(200);
        expect([401, 409]).toContain(codes[1]);
        const active = await db.query<{ id: string }[]>(
          `SELECT id FROM users WHERE id = ANY($1) AND status = 'active'`,
          [[admin.id, plain.id]],
        );
        expect(active).toHaveLength(1);
      });
    });
  });
});
