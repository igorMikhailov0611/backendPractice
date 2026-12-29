import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import type { Config } from '@/core/config/config.types';
import { RbacService } from '@/modules/rbac/rbac.service';
import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

/** The one-time `transformations` permission seed and its readiness rule (common doc 1.1, step A5). */
describe('transformations permission seed (e2e, step A5)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let seeder: TransformationPermissionSeeder;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
    seeder = app.get(TransformationPermissionSeeder);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDatabase(app);
  });
  afterEach(() => jest.restoreAllMocks());

  async function registerUser(): Promise<string> {
    overrideConfig(app, { REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false' });
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: {
        email: `seed-${randomUUID()}@example.com`,
        password: 'correct horse 42',
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json<{ id: string }>().id;
  }

  /** The two default roles, each held by one user. */
  async function twoUsers() {
    const adminId = await registerUser();
    const userId = await registerUser();
    await seedRbac(app, adminId);
    return { adminId, userId };
  }

  const ACTIONS = [
    'convert',
    'history',
    'history_any',
    'download',
    'download_any',
  ];
  /** Asks the real policy, not the tables: what may this user actually do? */
  const allowedActions = async (userId: string): Promise<string[]> => {
    const allowed: string[] = [];
    for (const action of ACTIONS) {
      const decision = await app
        .get(RbacService)
        .authorize(userId, 'transformations', action);
      if (decision.allowed) allowed.push(action);
    }
    return allowed;
  };
  const version = async () =>
    Number(
      (
        await db.query<{ version: string }[]>(
          'SELECT version FROM rbac_policy_state WHERE id = 1',
        )
      )[0].version,
    );
  const permissionCount = () =>
    db
      .query<
        unknown[]
      >(`SELECT 1 FROM permissions WHERE name = 'transformations'`)
      .then((rows) => rows.length);
  const readyStatus = async () =>
    (await app.inject({ method: 'GET', url: '/health/ready' })).statusCode;

  it('first run: user gets convert/history/download, admin everything, in force at once', async () => {
    const { adminId, userId } = await twoUsers();
    expect(await allowedActions(userId)).toEqual([]);
    const before = await version();

    expect(await seeder.run()).toBe('seeded');

    expect(await version()).toBe(before + 1);
    expect(await allowedActions(userId)).toEqual([
      'convert',
      'history',
      'download',
    ]);
    expect(await allowedActions(adminId)).toEqual(ACTIONS);
  });

  it('a repeated run changes nothing and does not restore a removed grant', async () => {
    const { userId } = await twoUsers();
    await seeder.run();
    await db.query(
      `DELETE FROM grants g USING roles r, permissions p
       WHERE g.role_id = r.id AND g.permission_id = p.id
         AND r.name = 'user' AND p.name = 'transformations'`,
    );
    await db.query('UPDATE rbac_policy_state SET version = version + 1');
    const before = await version();

    expect(await seeder.run()).toBe('already_present');

    expect(await version()).toBe(before);
    expect(await allowedActions(userId)).toEqual([]);
  });

  it('no admin role → still seeded, for user only', async () => {
    await db.query(`INSERT INTO roles (name) VALUES ('user')`);

    expect(await seeder.run()).toBe('seeded');

    const grants = await db.query<{ name: string }[]>(
      'SELECT r.name FROM grants g JOIN roles r ON r.id = g.role_id',
    );
    expect(grants).toEqual([{ name: 'user' }]);
  });

  it('two instances starting together: one seeds, the other finds it', async () => {
    await twoUsers();

    const results = await Promise.all([seeder.run(), seeder.run()]);

    expect(results.sort()).toEqual(['already_present', 'seeded']);
    expect(await permissionCount()).toBe(1);
  });

  it('no user role → nothing written, not ready; the probe heals it once the role exists', async () => {
    const before = await version();
    expect(await seeder.run()).toBe('user_role_missing');
    expect(await permissionCount()).toBe(0);
    expect(await version()).toBe(before);
    expect(await readyStatus()).toBe(503);

    await db.query(`INSERT INTO roles (name) VALUES ('user')`);

    expect(await readyStatus()).toBe(200);
    expect(await permissionCount()).toBe(1);
  });

  it('an admin deletes the permission while the app runs → the probe does not bring it back', async () => {
    await twoUsers();
    await seeder.run();
    // Grants first, as the admin API requires (409 while a grant still uses the permission).
    await db.query(
      `DELETE FROM grants WHERE permission_id =
         (SELECT id FROM permissions WHERE name = 'transformations')`,
    );
    await db.query(`DELETE FROM permissions WHERE name = 'transformations'`);

    expect(await readyStatus()).toBe(200);
    expect(await permissionCount()).toBe(0);
  });

  it('the database fails during a probe → 503, and the next probe recovers', async () => {
    await seeder.run(); // no roles: not ready
    await db.query(`INSERT INTO roles (name) VALUES ('user')`);
    jest.spyOn(seeder, 'run').mockRejectedValueOnce(new Error('db down'));

    expect(await readyStatus()).toBe(503);
    expect(await readyStatus()).toBe(200);
  });

  it('first start on an empty RBAC database: the bootstrap runs BEFORE the seed, so one boot is enough', async () => {
    const adminId = await registerUser();
    jest.restoreAllMocks();
    // Both services read config during startup, before a test could reach the instance.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with .call(this) below
    const real = ConfigService.prototype.get;
    jest.spyOn(ConfigService.prototype, 'get').mockImplementation(function (
      this: ConfigService,
      key: keyof Config,
    ) {
      return key === 'RBAC_BOOTSTRAP_ADMIN_USER_ID'
        ? adminId
        : (real.call(this, key) as string);
    });

    const fresh = await createE2eApp();
    try {
      const decision = await fresh
        .get(RbacService)
        .authorize(adminId, 'transformations', 'convert');
      expect(decision.allowed).toBe(true);
    } finally {
      await fresh.close();
    }
  });
});
