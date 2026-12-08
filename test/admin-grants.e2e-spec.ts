import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { RbacBootstrapService } from '@/modules/rbac/rbac-bootstrap.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';

interface GrantBody {
  id: string;
  roleId: string;
  permissionId: string;
  allActions: boolean;
  actions: string[];
  createdAt: string;
  updatedAt: string;
}

/**
 * `/admin/rbac/grants` over HTTP against real Postgres (plan Step 10, rbac doc 1.3.4).
 * Each test: two active users, bootstrap → the first is `admin`, the second plain `user`.
 * Bootstrap grants: user→users {read, update, delete}; admin→rbac (all); admin→users (all).
 */
describe('/admin/rbac/grants (e2e, RBAC Step 10)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let admin: string;
  let plain: string;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
  });
  afterAll(async () => {
    await app.close();
  });

  const PASSWORD = 'correct horse 42';

  async function registerAndLogin(): Promise<{ id: string; token: string }> {
    const email = `grants-${randomUUID()}@example.com`;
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
    const a = await registerAndLogin();
    const p = await registerAndLogin();
    admin = a.token;
    plain = p.token;
    jest.restoreAllMocks();
    overrideConfig(app, { ...flags, RBAC_BOOTSTRAP_ADMIN_USER_ID: a.id });
    await expect(app.get(RbacBootstrapService).run()).resolves.toMatchObject({
      run: true,
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const call = (
    token: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/admin/rbac/grants${url}`,
      cookies: { access_token: token },
      payload,
    });

  const version = async (): Promise<number> => {
    const [row] = await db.query<{ version: string }[]>(
      'SELECT version FROM rbac_policy_state WHERE id = 1',
    );
    return Number(row.version);
  };
  const idOf = async (table: 'roles' | 'permissions', name: string) => {
    const [row] = await db.query<{ id: string }[]>(
      `SELECT id FROM ${table} WHERE name = $1`,
      [name],
    );
    return row.id;
  };
  const newRole = async (name = 'editor'): Promise<string> => {
    const [row] = await db.query<{ id: string }[]>(
      'INSERT INTO roles (name) VALUES ($1) RETURNING id',
      [name],
    );
    return row.id;
  };
  /** The bootstrap grant of `role` on `permission`. */
  const grantOf = async (role: string, permission: string) => {
    const res = await call(admin, 'GET', '');
    const [roleId, permissionId] = [
      await idOf('roles', role),
      await idOf('permissions', permission),
    ];
    return res
      .json<GrantBody[]>()
      .find((g) => g.roleId === roleId && g.permissionId === permissionId)!;
  };

  describe('admin (rbac@manage)', () => {
    it('GET → 200, the bootstrap grants in both shapes', async () => {
      const res = await call(admin, 'GET', '');

      expect(res.statusCode).toBe(200);
      expect(res.json<GrantBody[]>()).toHaveLength(3);
      expect(await grantOf('user', 'users')).toMatchObject({
        allActions: false,
        actions: ['delete', 'read', 'update'],
      });
      expect(await grantOf('admin', 'rbac')).toMatchObject({
        allActions: true,
        actions: [],
      });
      expect(
        Object.keys(await grantOf('admin', 'rbac')).sort((a, b) =>
          a.localeCompare(b),
        ),
      ).toEqual([
        'actions',
        'allActions',
        'createdAt',
        'id',
        'permissionId',
        'roleId',
        'updatedAt',
      ]);
    });

    it.each([
      ['omitted', undefined],
      ['empty', []],
    ])(
      'POST with actions %s → 201 { allActions: true, actions: [] }, version +1',
      async (_label, actions) => {
        const roleId = await newRole();
        const permissionId = await idOf('permissions', 'users');
        const before = await version();

        const res = await call(admin, 'POST', '', {
          roleId,
          permissionId,
          actions,
        });

        expect(res.statusCode).toBe(201);
        expect(res.json()).toMatchObject({
          roleId,
          permissionId,
          allActions: true,
          actions: [],
        });
        expect(await version()).toBe(before + 1);
      },
    );

    it('POST with explicit actions → 201, normalized and sorted', async () => {
      const res = await call(admin, 'POST', '', {
        roleId: await newRole(),
        permissionId: await idOf('permissions', 'users'),
        actions: [' List ', 'read'],
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({
        allActions: false,
        actions: ['list', 'read'],
      });
    });

    it('PUT explicit → all actions and back; grant_actions follow', async () => {
      const grant = await grantOf('user', 'users');
      const body = { roleId: grant.roleId, permissionId: grant.permissionId };

      const toAll = await call(admin, 'PUT', `/${grant.id}`, body);
      expect(toAll.statusCode).toBe(200);
      expect(toAll.json()).toMatchObject({ allActions: true, actions: [] });
      expect(
        await db.query('SELECT 1 FROM grant_actions WHERE grant_id = $1', [
          grant.id,
        ]),
      ).toEqual([]);

      const back = await call(admin, 'PUT', `/${grant.id}`, {
        ...body,
        actions: ['read'],
      });
      expect(back.json()).toMatchObject({
        allActions: false,
        actions: ['read'],
      });
    });

    it('DELETE → 204, the grant and its action links are gone', async () => {
      const grant = await grantOf('user', 'users');

      const res = await call(admin, 'DELETE', `/${grant.id}`);

      expect(res.statusCode).toBe(204);
      expect(
        await db.query('SELECT 1 FROM grant_actions WHERE grant_id = $1', [
          grant.id,
        ]),
      ).toEqual([]);
    });
  });

  describe('a plain user → 403 before anything else', () => {
    it.each([
      ['GET', ''],
      ['POST', ''],
      ['PUT', `/${randomUUID()}`],
      ['DELETE', '/not-a-uuid'],
    ] as const)('%s %s → 403 permission_denied', async (method, url) => {
      const res = await call(plain, method, url, {
        roleId: randomUUID(),
        permissionId: randomUUID(),
      });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'permission_denied' });
    });
  });

  describe('errors (admin)', () => {
    it.each([
      ['a non-uuid roleId', { roleId: 'x', permissionId: randomUUID() }],
      ['a missing permissionId', { roleId: randomUUID() }],
      [
        'a duplicate action',
        {
          roleId: randomUUID(),
          permissionId: randomUUID(),
          actions: ['read', 'READ'],
        },
      ],
    ])('POST with %s → 400 (DTO)', async (_label, payload) => {
      expect((await call(admin, 'POST', '', payload)).statusCode).toBe(400);
    });

    it('POST with an action that the permission does not have → 400, nothing written', async () => {
      const before = await version();

      const res = await call(admin, 'POST', '', {
        roleId: await newRole(),
        permissionId: await idOf('permissions', 'rbac'),
        actions: ['manage', 'read'], // `read` belongs to `users`, not to `rbac`
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad_request' });
      expect(await version()).toBe(before);
    });

    it.each([
      ['role', 'roleId'],
      ['permission', 'permissionId'],
    ])('POST with an unknown %s → 404', async (_label, field) => {
      const payload = {
        roleId: await newRole(),
        permissionId: await idOf('permissions', 'users'),
        [field]: randomUUID(),
      };

      const res = await call(admin, 'POST', '', payload);

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ code: 'not_found' });
    });

    it.each(['PUT', 'DELETE'] as const)(
      '%s an unknown grant → 404, version unchanged',
      async (method) => {
        const before = await version();
        const res = await call(admin, method, `/${randomUUID()}`, {
          roleId: await idOf('roles', 'user'),
          permissionId: await idOf('permissions', 'users'),
        });
        expect(res.statusCode).toBe(404);
        expect(await version()).toBe(before);
      },
    );

    it('POST a pair that already has a grant → 409, version unchanged', async () => {
      const before = await version();

      const res = await call(admin, 'POST', '', {
        roleId: await idOf('roles', 'user'),
        permissionId: await idOf('permissions', 'users'),
      });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'conflict' });
      expect(await version()).toBe(before);
    });

    it('PUT moving a grant onto an existing pair → 409', async () => {
      // user→users exists; moving admin→users onto role `user` collides with it.
      const grant = await grantOf('admin', 'users');

      const res = await call(admin, 'PUT', `/${grant.id}`, {
        roleId: await idOf('roles', 'user'),
        permissionId: grant.permissionId,
      });

      expect(res.statusCode).toBe(409);
    });

    describe('admin invariant: someone must keep rbac@manage', () => {
      it("DELETE admin's grant on rbac → 409, the grant survives, admin keeps access", async () => {
        const grant = await grantOf('admin', 'rbac');
        const before = await version();

        const res = await call(admin, 'DELETE', `/${grant.id}`);

        expect(res.statusCode).toBe(409);
        expect(await version()).toBe(before);
        expect((await call(admin, 'GET', '')).statusCode).toBe(200);
      });

      it("PUT admin's rbac grant to explicit [manage] → 200 (still holds rbac@manage)", async () => {
        const grant = await grantOf('admin', 'rbac');

        const res = await call(admin, 'PUT', `/${grant.id}`, {
          roleId: grant.roleId,
          permissionId: grant.permissionId,
          actions: ['manage'],
        });

        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({
          allActions: false,
          actions: ['manage'],
        });
      });

      it("PUT moving admin's rbac grant to another permission → 409", async () => {
        const grant = await grantOf('admin', 'rbac');
        const [other] = await db.query<{ id: string }[]>(
          "INSERT INTO permissions (name) VALUES ('reports') RETURNING id",
        );

        const res = await call(admin, 'PUT', `/${grant.id}`, {
          roleId: grant.roleId,
          permissionId: other.id,
        });

        expect(res.statusCode).toBe(409);
        expect((await grantOf('admin', 'rbac')).id).toBe(grant.id);
      });
    });
  });
});
