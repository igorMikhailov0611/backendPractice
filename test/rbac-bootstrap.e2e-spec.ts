import { randomUUID } from 'node:crypto';

import { Controller, Get } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';
import { RbacBootstrapService } from '@/modules/rbac/rbac-bootstrap.service';
import { UserStatus } from '@/modules/users/entities/user.entity';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';

/** One route per seeded role's "signature" permission. */
@Controller('e2e-bootstrap-probe')
class BootstrapProbeController {
  @Get('admin')
  @RequirePermission('rbac', 'manage')
  admin(): string {
    return 'reached';
  }

  @Get('user')
  @RequirePermission('users', 'read')
  user(): string {
    return 'reached';
  }

  @Get('list')
  @RequirePermission('users', 'list')
  list(): string {
    return 'reached';
  }
}

describe('RBAC bootstrap (e2e, rbac doc 1.1, plan Step 5)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;

  beforeAll(async () => {
    // RBAC_BOOTSTRAP_ADMIN_USER_ID is '' in test-env.ts: the startup run is skipped.
    app = await createE2eApp({ controllers: [BootstrapProbeController] });
    db = app.get(DataSource);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetDatabase(app);
  });
  afterEach(() => jest.restoreAllMocks());

  const PASSWORD = 'correct horse 42';

  /** Like a restart with this value in .env: the service reads the variable on every run. */
  const bootstrapWith = (adminUserId: string) => {
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminUserId,
    });
    return app.get(RbacBootstrapService).run();
  };

  /** Registers an active user (confirmation off) and logs in. */
  async function user() {
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    });
    const email = `boot-${randomUUID()}@example.com`;
    const registered = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email, password: PASSWORD },
    });
    expect(registered.statusCode).toBe(201);
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: PASSWORD },
    });
    expect(login.statusCode).toBe(204);
    return {
      id: registered.json<{ id: string }>().id,
      accessToken: login.cookies.find((c) => c.name === 'access_token')!.value,
    };
  }

  const probe = (path: string, accessToken: string) =>
    app.inject({
      method: 'GET',
      url: `/e2e-bootstrap-probe/${path}`,
      cookies: { access_token: accessToken },
    });

  const roleNamesOf = async (userId: string): Promise<string[]> => {
    const rows = await db.query<{ name: string }[]>(
      `SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id
       WHERE ur.user_id = $1 ORDER BY r.name`,
      [userId],
    );
    return rows.map((row) => row.name);
  };
  const count = async (table: string): Promise<number> => {
    const [row] = await db.query<{ n: string }[]>(
      `SELECT count(*) AS n FROM ${table}`,
    );
    return Number(row.n);
  };
  const version = async (): Promise<number> => {
    const [row] = await db.query<{ version: string }[]>(
      'SELECT version FROM rbac_policy_state WHERE id = 1',
    );
    return Number(row.version);
  };

  describe('skipped: the tables stay empty, the policy denies everything', () => {
    it('variable unset → not_configured, nothing written, version unchanged', async () => {
      const before = await version();

      await expect(bootstrapWith('')).resolves.toEqual({
        run: false,
        reason: 'not_configured',
      });
      expect(await count('roles')).toBe(0);
      expect(await count('permissions')).toBe(0);
      expect(await version()).toBe(before);
    });

    it('an id that matches no user → admin_user_not_found', async () => {
      await expect(bootstrapWith(randomUUID())).resolves.toEqual({
        run: false,
        reason: 'admin_user_not_found',
      });
      expect(await count('roles')).toBe(0);
    });

    it('a blocked user → admin_user_inactive', async () => {
      const blocked = await user();
      await db.query('UPDATE users SET status = $1 WHERE id = $2', [
        UserStatus.Blocked,
        blocked.id,
      ]);

      await expect(bootstrapWith(blocked.id)).resolves.toEqual({
        run: false,
        reason: 'admin_user_inactive',
      });
      expect(await count('roles')).toBe(0);
    });
  });

  describe('run', () => {
    it('seeds the catalog, admin for the configured user, user for other ACTIVE users only', async () => {
      const admin = await user();
      const other = await user();
      const pending = await user();
      await db.query('UPDATE users SET status = $1 WHERE id = $2', [
        UserStatus.Pending,
        pending.id,
      ]);
      const before = await version();

      const result = await bootstrapWith(admin.id);

      expect(result).toEqual({ run: true, version: before + 1 });
      expect(await roleNamesOf(admin.id)).toEqual(['admin']);
      expect(await roleNamesOf(other.id)).toEqual(['user']);
      expect(await roleNamesOf(pending.id)).toEqual([]);

      const catalog = await db.query<
        { permission: string; actions: string[] }[]
      >(
        `SELECT p.name AS permission, array_agg(pa.name ORDER BY pa.name) AS actions
         FROM permissions p JOIN permission_actions pa ON pa.permission_id = p.id
         GROUP BY p.name ORDER BY p.name`,
      );
      expect(catalog).toEqual([
        { permission: 'rbac', actions: ['manage'] },
        {
          permission: 'users',
          actions: [
            'delete',
            'delete_any',
            'list',
            'read',
            'read_any',
            'update',
            'update_any',
          ],
        },
      ]);
    });

    it('the new policy is enforced right away, on the existing access cookies', async () => {
      const admin = await user();
      const other = await user();
      // Before: empty policy → everyone denied.
      expect((await probe('admin', admin.accessToken)).statusCode).toBe(403);

      await bootstrapWith(admin.id);

      expect((await probe('admin', admin.accessToken)).statusCode).toBe(200);
      expect((await probe('list', admin.accessToken)).statusCode).toBe(200);
      expect((await probe('user', other.accessToken)).statusCode).toBe(200);
      expect((await probe('admin', other.accessToken)).statusCode).toBe(403);
      // users@list is admin-only: `user` gets read/update/delete, nothing else.
      expect((await probe('list', other.accessToken)).statusCode).toBe(403);
    });
  });

  describe('runs once ("a repeated run does not reassign roles")', () => {
    it('a second run, even with another admin id → already_initialized, nothing changes', async () => {
      const admin = await user();
      const other = await user();
      await bootstrapWith(admin.id);
      const before = {
        version: await version(),
        userRoles: await count('user_roles'),
        roles: await count('roles'),
      };

      await expect(bootstrapWith(other.id)).resolves.toEqual({
        run: false,
        reason: 'already_initialized',
      });
      expect(await roleNamesOf(other.id)).toEqual(['user']);
      expect({
        version: await version(),
        userRoles: await count('user_roles'),
        roles: await count('roles'),
      }).toEqual(before);
    });

    it('two instances starting together: the row lock lets exactly one seed, the other skips', async () => {
      const admin = await user();
      overrideConfig(app, { RBAC_BOOTSTRAP_ADMIN_USER_ID: admin.id });
      const service = app.get(RbacBootstrapService);

      const results = await Promise.all([service.run(), service.run()]);

      expect(results.filter((r) => r.run)).toHaveLength(1);
      expect(results.filter((r) => !r.run)).toEqual([
        { run: false, reason: 'already_initialized' },
      ]);
      expect(await count('roles')).toBe(2);
    });
  });
});
