import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { RbacBootstrapService } from '@/modules/rbac/rbac-bootstrap.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';

interface PermissionBody {
  id: string;
  name: string;
  description: string | null;
  actions: string[];
  createdAt: string;
  updatedAt: string;
}

/**
 * `/admin/rbac/permissions` over HTTP against real Postgres (plan Step 9, rbac doc 1.3.3).
 * Each test: two active users, bootstrap → the first is `admin`, the second plain `user`.
 */
describe('/admin/rbac/permissions (e2e, RBAC Step 9)', () => {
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
    const email = `perms-${randomUUID()}@example.com`;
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
      url: `/admin/rbac/permissions${url}`,
      cookies: { access_token: token },
      payload,
    });

  const version = async (): Promise<number> => {
    const [row] = await db.query<{ version: string }[]>(
      'SELECT version FROM rbac_policy_state WHERE id = 1',
    );
    return Number(row.version);
  };
  const permission = async (name: string): Promise<PermissionBody> => {
    const res = await call(admin, 'GET', '');
    return res.json<PermissionBody[]>().find((p) => p.name === name)!;
  };
  const actionIds = async (permissionId: string) =>
    db.query<{ id: string; name: string }[]>(
      'SELECT id, name FROM permission_actions WHERE permission_id = $1 ORDER BY name',
      [permissionId],
    );
  const create = async (name: string, actions: string[]) => {
    const res = await call(admin, 'POST', '', { name, actions });
    expect(res.statusCode).toBe(201);
    return res.json<PermissionBody>();
  };
  /** A role with a grant on `permissionId`: explicit `actions`, or all_actions when null. */
  const grantRole = async (permissionId: string, actions: string[] | null) => {
    const [role] = await db.query<{ id: string }[]>(
      'INSERT INTO roles (name) VALUES ($1) RETURNING id',
      [`r${randomUUID().slice(0, 8)}`],
    );
    const [grant] = await db.query<{ id: string }[]>(
      `INSERT INTO grants (role_id, permission_id, all_actions) VALUES ($1, $2, $3)
       RETURNING id`,
      [role.id, permissionId, actions === null],
    );
    for (const action of actions ?? []) {
      await db.query(
        `INSERT INTO grant_actions (grant_id, permission_action_id)
         SELECT $1, id FROM permission_actions WHERE permission_id = $2 AND name = $3`,
        [grant.id, permissionId, action],
      );
    }
  };

  describe('admin (rbac@manage)', () => {
    it('GET → 200, the bootstrap permissions with sorted action names', async () => {
      const res = await call(admin, 'GET', '');

      expect(res.statusCode).toBe(200);
      const body = res.json<PermissionBody[]>();
      expect(body.map((p) => [p.name, p.actions])).toEqual([
        ['rbac', ['manage']],
        [
          'users',
          [
            'delete',
            'delete_any',
            'list',
            'read',
            'read_any',
            'update',
            'update_any',
          ],
        ],
      ]);
      expect(Object.keys(body[0]).sort((a, b) => a.localeCompare(b))).toEqual([
        'actions',
        'createdAt',
        'description',
        'id',
        'name',
        'updatedAt',
      ]);
    });

    it('POST → 201, name and actions normalized, version +1', async () => {
      const before = await version();

      const res = await call(admin, 'POST', '', {
        name: ' Reports ',
        description: '',
        actions: ['Read', ' export '],
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({
        name: 'reports',
        description: null,
        actions: ['export', 'read'],
      });
      expect(await version()).toBe(before + 1);
    });

    it('PUT keeps the ids of the actions that stay (explicit grants stay valid)', async () => {
      const p = await create('reports', ['read', 'export']);
      const [, readBefore] = await actionIds(p.id); // sorted: export, read
      await grantRole(p.id, ['read']);

      const res = await call(admin, 'PUT', `/${p.id}`, {
        name: 'reports',
        actions: ['read', 'share'],
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ actions: ['read', 'share'] });
      const after = await actionIds(p.id);
      expect(after.find((a) => a.name === 'read')!.id).toBe(readBefore.id);
    });

    it('PUT changing only the actions still moves updatedAt', async () => {
      const p = await create('reports', ['read']);

      const res = await call(admin, 'PUT', `/${p.id}`, {
        name: 'reports',
        actions: ['read', 'export'],
      });

      expect(
        new Date(res.json<PermissionBody>().updatedAt).getTime(),
      ).toBeGreaterThan(new Date(p.updatedAt).getTime());
    });

    it('PUT removing an action held ONLY by an all_actions grant → 200', async () => {
      const p = await create('reports', ['read', 'export']);
      await grantRole(p.id, null);

      const res = await call(admin, 'PUT', `/${p.id}`, {
        name: 'reports',
        actions: ['read'],
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ actions: ['read'] });
    });

    it('DELETE an ungranted permission → 204, its actions go with it', async () => {
      const p = await create('reports', ['read']);
      const before = await version();

      const res = await call(admin, 'DELETE', `/${p.id}`);

      expect(res.statusCode).toBe(204);
      expect(await actionIds(p.id)).toEqual([]);
      expect(await version()).toBe(before + 1);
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
        name: 'x',
        actions: ['y'],
      });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'permission_denied' });
    });
  });

  describe('errors (admin)', () => {
    it.each([
      ['a duplicate action', ['read', 'read']],
      ['a duplicate after normalization', ['read', 'READ']],
      ['no actions', []],
      ['65 actions', Array.from({ length: 65 }, (_, i) => `a${i}`)],
    ])('POST with %s → 400 bad_request', async (_label, actions) => {
      const res = await call(admin, 'POST', '', { name: 'reports', actions });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad_request' });
    });

    it.each(['PUT', 'DELETE'] as const)(
      '%s an unknown id → 404, version unchanged',
      async (method) => {
        const before = await version();
        const res = await call(admin, method, `/${randomUUID()}`, {
          name: 'x',
          actions: ['y'],
        });
        expect(res.statusCode).toBe(404);
        expect(await version()).toBe(before);
      },
    );

    it('POST a taken name → 409, version unchanged', async () => {
      const before = await version();
      const res = await call(admin, 'POST', '', {
        name: 'Users',
        actions: ['read'],
      });
      expect(res.statusCode).toBe(409);
      expect(await version()).toBe(before);
    });

    it('PUT removing an action held by an EXPLICIT grant → 409, nothing changes', async () => {
      // Bootstrap: role `user` has an explicit grant on users: read, update, delete.
      const users = await permission('users');
      const before = await version();

      const res = await call(admin, 'PUT', `/${users.id}`, {
        name: 'users',
        actions: users.actions.filter((a) => a !== 'update'),
      });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'conflict' });
      expect((await permission('users')).actions).toEqual(users.actions);
      expect(await version()).toBe(before);
    });

    it('DELETE a granted permission → 409, the grants survive (no CASCADE)', async () => {
      const users = await permission('users');

      const res = await call(admin, 'DELETE', `/${users.id}`);

      expect(res.statusCode).toBe(409);
      const grants = await db.query<unknown[]>(
        'SELECT 1 FROM grants WHERE permission_id = $1',
        [users.id],
      );
      expect(grants.length).toBeGreaterThan(0);
    });

    describe('admin invariant: someone must keep rbac@manage', () => {
      it('renaming `rbac` → 409, version unchanged', async () => {
        const rbac = await permission('rbac');
        const before = await version();

        const res = await call(admin, 'PUT', `/${rbac.id}`, {
          name: 'rbac2',
          actions: ['manage'],
        });

        expect(res.statusCode).toBe(409);
        expect((await permission('rbac')).id).toBe(rbac.id);
        expect(await version()).toBe(before);
      });

      it('removing `manage` from `rbac` (admin holds it via all_actions) → 409, admin keeps access', async () => {
        const rbac = await permission('rbac');

        const res = await call(admin, 'PUT', `/${rbac.id}`, {
          name: 'rbac',
          actions: ['audit'],
        });

        expect(res.statusCode).toBe(409);
        expect((await permission('rbac')).actions).toEqual(['manage']);
        // The proof that matters: the admin can still reach the admin API.
        expect((await call(admin, 'GET', '')).statusCode).toBe(200);
      });
    });
  });
});
