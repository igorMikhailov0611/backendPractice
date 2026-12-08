import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { RbacBootstrapService } from '@/modules/rbac/rbac-bootstrap.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';

/**
 * `/admin/rbac/users/{userId}/roles` over HTTP against real Postgres (plan Step 11, rbac doc 1.3.5).
 * Each test: two active users, bootstrap → the first is `admin`, the second plain `user`.
 *
 * The key property: roles are NOT in the JWT. The same `access_token` cookie gets a different
 * answer as soon as the assignment changes, without a new login.
 */
describe('/admin/rbac/users/{userId}/roles (e2e, RBAC Step 11)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let admin: { id: string; token: string };
  let plain: { id: string; token: string };
  let adminRoleId: string;
  let userRoleId: string;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
  });
  afterAll(async () => {
    await app.close();
  });

  const PASSWORD = 'correct horse 42';
  const DUP = randomUUID();

  async function registerAndLogin(): Promise<{ id: string; token: string }> {
    const email = `user-roles-${randomUUID()}@example.com`;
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

  const roleId = async (name: string): Promise<string> => {
    const [row] = await db.query<{ id: string }[]>(
      'SELECT id FROM roles WHERE name = $1',
      [name],
    );
    return row.id;
  };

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
    adminRoleId = await roleId('admin');
    userRoleId = await roleId('user');
  });
  afterEach(() => jest.restoreAllMocks());

  const call = (
    token: string,
    method: 'GET' | 'PUT',
    userId: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/admin/rbac/users/${userId}/roles`,
      cookies: { access_token: token },
      payload,
    });

  /** Any rbac@manage route: is this token an admin right now? */
  const canManage = async (token: string): Promise<number> =>
    (
      await app.inject({
        method: 'GET',
        url: '/admin/rbac/roles',
        cookies: { access_token: token },
      })
    ).statusCode;

  const version = async (): Promise<number> => {
    const [row] = await db.query<{ version: string }[]>(
      'SELECT version FROM rbac_policy_state WHERE id = 1',
    );
    return Number(row.version);
  };
  const storedRoleIds = async (userId: string): Promise<string[]> =>
    (
      await db.query<{ role_id: string }[]>(
        'SELECT role_id FROM user_roles WHERE user_id = $1 ORDER BY role_id',
        [userId],
      )
    ).map((r) => r.role_id);

  describe('admin (rbac@manage)', () => {
    it('GET → 200 { userId, roleIds } and nothing else', async () => {
      const res = await call(admin.token, 'GET', plain.id);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ userId: plain.id, roleIds: [userRoleId] });
    });

    it('PUT → 200, the same JWT gets a different answer on the next request', async () => {
      expect(await canManage(plain.token)).toBe(403);
      const before = await version();

      const res = await call(admin.token, 'PUT', plain.id, {
        roleIds: [userRoleId, adminRoleId],
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        userId: plain.id,
        roleIds: [adminRoleId, userRoleId].sort((a, b) => a.localeCompare(b)),
      });
      expect(await version()).toBe(before + 1);
      // Same cookie, no new login: roles are read from the snapshot, not the token.
      expect(await canManage(plain.token)).toBe(200);
    });

    it('PUT roleIds: [] → 200, that user gets 403 on everything protected', async () => {
      // Make plain an admin first, so taking every role away is observable on a 200 route.
      await call(admin.token, 'PUT', plain.id, { roleIds: [adminRoleId] });
      expect(await canManage(plain.token)).toBe(200);

      const res = await call(admin.token, 'PUT', plain.id, { roleIds: [] });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ userId: plain.id, roleIds: [] });
      expect(await storedRoleIds(plain.id)).toEqual([]);
      expect(await canManage(plain.token)).toBe(403);
      expect((await call(plain.token, 'GET', plain.id)).statusCode).toBe(403);
    });

    it('an admin may drop their own admin role while another admin remains', async () => {
      await call(admin.token, 'PUT', plain.id, { roleIds: [adminRoleId] });

      const res = await call(admin.token, 'PUT', admin.id, {
        roleIds: [userRoleId],
      });

      expect(res.statusCode).toBe(200);
      expect(await canManage(admin.token)).toBe(403);
      expect(await canManage(plain.token)).toBe(200);
    });
  });

  describe('a plain user → 403 before anything else', () => {
    it.each([
      ['GET an existing user', 'GET', 'admin'],
      ['GET an unknown user', 'GET', 'ghost'],
      ['GET a non-uuid', 'GET', 'bad'],
      ['PUT (self-promotion)', 'PUT', 'self'],
    ] as const)(
      '%s → 403 permission_denied',
      async (_label, method, target) => {
        // Resolved here, not in the table: the ids only exist after beforeEach.
        const id = {
          admin: admin.id,
          ghost: randomUUID(),
          bad: 'not-a-uuid',
          self: plain.id,
        }[target];
        const res = await call(plain.token, method, id, {
          roleIds: [adminRoleId],
        });

        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ code: 'permission_denied' });
        expect(await storedRoleIds(plain.id)).toEqual([userRoleId]);
      },
    );
  });

  describe('errors (admin)', () => {
    it.each([
      ['missing roleIds', {}],
      ['a non-uuid item', { roleIds: ['admin'] }],
      [
        'a duplicate',
        {
          // Same UUID in two cases: the DTO lowercases first, so this is a duplicate.
          roleIds: [DUP, DUP.toUpperCase()],
        },
      ],
    ])('PUT with %s → 400, version unchanged', async (_label, payload) => {
      const before = await version();
      const res = await call(admin.token, 'PUT', plain.id, payload);

      expect(res.statusCode).toBe(400);
      expect(await version()).toBe(before);
    });

    it('a non-uuid userId → 400', async () => {
      expect((await call(admin.token, 'GET', 'nope')).statusCode).toBe(400);
    });

    it('GET / PUT an unknown user → 404 not_found', async () => {
      const ghost = randomUUID();
      for (const res of [
        await call(admin.token, 'GET', ghost),
        await call(admin.token, 'PUT', ghost, { roleIds: [] }),
      ]) {
        expect(res.statusCode).toBe(404);
        expect(res.json()).toMatchObject({ code: 'not_found' });
      }
    });

    it('PUT with an unknown role → 404, the old roles and the version stay', async () => {
      const before = await version();

      const res = await call(admin.token, 'PUT', plain.id, {
        roleIds: [adminRoleId, randomUUID()],
      });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ code: 'not_found' });
      expect(await storedRoleIds(plain.id)).toEqual([userRoleId]);
      expect(await version()).toBe(before);
    });

    it('removing the last admin → 409, rolled back: roles, version and access all stay', async () => {
      const before = await version();

      const res = await call(admin.token, 'PUT', admin.id, { roleIds: [] });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'conflict' });
      expect(await storedRoleIds(admin.id)).toEqual([adminRoleId]);
      expect(await version()).toBe(before);
      expect(await canManage(admin.token)).toBe(200);
    });

    it('moving admin to an inactive user does not count: 409', async () => {
      await db.query("UPDATE users SET status = 'blocked' WHERE id = $1", [
        plain.id,
      ]);
      // Give the blocked user admin straight in SQL, then try to strip the only ACTIVE admin.
      await db.query(
        'INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)',
        [plain.id, adminRoleId],
      );

      const res = await call(admin.token, 'PUT', admin.id, {
        roleIds: [userRoleId],
      });

      expect(res.statusCode).toBe(409);
    });
  });
});
