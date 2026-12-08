import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { RbacBootstrapService } from '@/modules/rbac/rbac-bootstrap.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';

interface RoleBody {
  id: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * `/admin/rbac/roles` over HTTP against real Postgres (plan Step 8, rbac doc 1.3.2).
 * Each test: two active users, bootstrap → the first is `admin`, the second plain `user`.
 */
describe('/admin/rbac/roles (e2e, RBAC Step 8)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let admin: string; // access-token cookie values
  let plain: string;
  let plainId: string;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
  });
  afterAll(async () => {
    await app.close();
  });

  const PASSWORD = 'correct horse 42';

  async function registerAndLogin(): Promise<{ id: string; token: string }> {
    const email = `roles-${randomUUID()}@example.com`;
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
    plainId = p.id;
    jest.restoreAllMocks();
    overrideConfig(app, { ...flags, RBAC_BOOTSTRAP_ADMIN_USER_ID: a.id });
    await expect(app.get(RbacBootstrapService).run()).resolves.toMatchObject({
      run: true,
    });
  });
  afterEach(() => jest.restoreAllMocks());

  /** `app.inject` sends no Origin header → same-origin for CsrfGuard, like curl. */
  const call = (
    token: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/admin/rbac/roles${url}`,
      cookies: { access_token: token },
      payload,
    });

  const version = async (): Promise<number> => {
    const [row] = await db.query<{ version: string }[]>(
      'SELECT version FROM rbac_policy_state WHERE id = 1',
    );
    return Number(row.version);
  };
  const roleId = async (name: string): Promise<string> => {
    const [row] = await db.query<{ id: string }[]>(
      'SELECT id FROM roles WHERE name = $1',
      [name],
    );
    return row.id;
  };
  const create = async (name: string, description?: string) => {
    const res = await call(admin, 'POST', '', { name, description });
    expect(res.statusCode).toBe(201);
    return res.json<RoleBody>();
  };

  describe('admin (rbac@manage)', () => {
    it('GET → 200, the bootstrap roles sorted by name, exactly the 5 fields', async () => {
      const res = await call(admin, 'GET', '');

      expect(res.statusCode).toBe(200);
      const body = res.json<RoleBody[]>();
      expect(body.map((r) => r.name)).toEqual(['admin', 'user']);
      expect(Object.keys(body[0]).sort((a, b) => a.localeCompare(b))).toEqual([
        'createdAt',
        'description',
        'id',
        'name',
        'updatedAt',
      ]);
    });

    it('POST → 201, name normalized, "" description → null, version +1', async () => {
      const before = await version();

      const res = await call(admin, 'POST', '', {
        name: '  Content.Editor ',
        description: '   ',
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({
        name: 'content.editor',
        description: null,
      });
      expect(await version()).toBe(before + 1);
    });

    it('PUT → 200, full replacement (missing description clears it), version +1', async () => {
      const role = await create('editor', 'edits things');
      const before = await version();

      const res = await call(admin, 'PUT', `/${role.id}`, { name: 'writer' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        id: role.id,
        name: 'writer',
        description: null,
      });
      expect(await version()).toBe(before + 1);
    });

    it('DELETE an unused role → 204 with no body, row gone, version +1', async () => {
      const role = await create('temp');
      const before = await version();

      const res = await call(admin, 'DELETE', `/${role.id}`);

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
      expect(
        await db.query('SELECT 1 FROM roles WHERE id = $1', [role.id]),
      ).toEqual([]);
      expect(await version()).toBe(before + 1);
    });
  });

  describe('a plain user (no rbac@manage) → 403 before anything else', () => {
    it.each([
      ['GET', ''],
      ['POST', ''],
      ['PUT', `/${randomUUID()}`],
      ['DELETE', `/${randomUUID()}`],
      // A malformed id is still 403, not 400: guards run before ParseUUIDPipe.
      ['DELETE', '/not-a-uuid'],
    ] as const)('%s %s → 403 permission_denied', async (method, url) => {
      const before = await version();

      const res = await call(plain, method, url, { name: 'x' });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'permission_denied' });
      expect(await version()).toBe(before);
    });

    it('no cookie → 401 invalid_session', async () => {
      const res = await app.inject({ method: 'GET', url: '/admin/rbac/roles' });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('errors (admin)', () => {
    it.each([
      ['an invalid name', { name: '1bad' }],
      ['a missing name', {}],
      ['an unknown field', { name: 'ok', id: randomUUID() }],
      ['a 501-char description', { name: 'ok', description: 'd'.repeat(501) }],
    ])('POST with %s → 400 bad_request', async (_label, payload) => {
      const res = await call(admin, 'POST', '', payload);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad_request' });
    });

    it('a malformed id → 400', async () => {
      expect((await call(admin, 'DELETE', '/not-a-uuid')).statusCode).toBe(400);
    });

    it.each(['PUT', 'DELETE'] as const)(
      '%s an unknown id → 404 not_found, version unchanged',
      async (method) => {
        const before = await version();

        const res = await call(admin, method, `/${randomUUID()}`, {
          name: 'x',
        });

        expect(res.statusCode).toBe(404);
        expect(res.json()).toMatchObject({ code: 'not_found' });
        expect(await version()).toBe(before);
      },
    );

    it('POST a duplicate name (after normalization) → 409, version unchanged', async () => {
      const before = await version();

      const res = await call(admin, 'POST', '', { name: ' ADMIN ' });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'conflict' });
      expect(await version()).toBe(before);
    });

    it('PUT renaming onto a taken name → 409, the role keeps its name', async () => {
      const role = await create('editor');

      const res = await call(admin, 'PUT', `/${role.id}`, { name: 'user' });

      expect(res.statusCode).toBe(409);
      const [row] = await db.query<{ name: string }[]>(
        'SELECT name FROM roles WHERE id = $1',
        [role.id],
      );
      expect(row.name).toBe('editor');
    });

    it('DELETE a role with grants (`user`) → 409, the grants survive (no CASCADE)', async () => {
      const id = await roleId('user');
      // Take the role from every user so only the grants keep it "in use".
      await db.query('DELETE FROM user_roles WHERE role_id = $1', [id]);
      const before = await version();

      const res = await call(admin, 'DELETE', `/${id}`);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'conflict' });
      const grants = await db.query<unknown[]>(
        'SELECT 1 FROM grants WHERE role_id = $1',
        [id],
      );
      expect(grants.length).toBeGreaterThan(0);
      expect(await version()).toBe(before);
    });

    it('DELETE a role held by a user but with no grants → 409', async () => {
      const role = await create('holder');
      await db.query(
        'INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)',
        [plainId, role.id],
      );

      const res = await call(admin, 'DELETE', `/${role.id}`);

      expect(res.statusCode).toBe(409);
      expect(
        await db.query('SELECT 1 FROM roles WHERE id = $1', [role.id]),
      ).toHaveLength(1);
    });
  });
});
