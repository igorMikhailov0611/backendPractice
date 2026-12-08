import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';
import { runInTransaction } from 'typeorm-transactional';

import { ApiException } from '@/core/http/api-exception';
import { PolicyWriter } from '@/modules/rbac/policy-writer.service';
import { RbacBootstrapService } from '@/modules/rbac/rbac-bootstrap.service';
import { UserStatus } from '@/modules/users/entities/user.entity';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';

/**
 * PolicyWriter against real Postgres (plan Step 7). The admin API arrives in Steps 8–11, so each
 * "policy write" here is plain SQL wrapped exactly like a real one will be:
 * transaction → bumpVersion() → write → assertAdminRemains() → commit.
 */
describe('PolicyWriter (e2e, plan Step 7)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let writer: PolicyWriter;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
    writer = app.get(PolicyWriter);
  });

  afterAll(async () => {
    await app.close();
  });

  let adminId: string;
  let otherId: string;

  /** Two active users; the bootstrap makes the first one `admin`, the second one `user`. */
  beforeEach(async () => {
    await resetDatabase(app);
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
    });
    adminId = await registerUser();
    otherId = await registerUser();
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
    });
    await expect(app.get(RbacBootstrapService).run()).resolves.toMatchObject({
      run: true,
    });
  });
  afterEach(() => jest.restoreAllMocks());

  async function registerUser(): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: {
        email: `writer-${randomUUID()}@example.com`,
        password: 'correct horse 42',
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json<{ id: string }>().id;
  }

  /**
   * The shape every admin write will have. `db.query` inside joins the transaction:
   * typeorm-transactional patches the DataSource.
   */
  const policyWrite = (write: () => Promise<unknown>): Promise<void> =>
    runInTransaction(async () => {
      await writer.bumpVersion();
      await write();
      await writer.assertAdminRemains();
    });

  /** Resolves to 'ok' or to the HTTP status of the ApiException. */
  const outcome = (p: Promise<void>): Promise<'ok' | number> =>
    p.then(
      () => 'ok' as const,
      (e: unknown) => {
        if (e instanceof ApiException) return e.getStatus();
        throw e;
      },
    );

  const roleId = async (name: string): Promise<string> => {
    const [row] = await db.query<{ id: string }[]>(
      'SELECT id FROM roles WHERE name = $1',
      [name],
    );
    return row.id;
  };
  const version = async (): Promise<number> => {
    const [row] = await db.query<{ version: string }[]>(
      'SELECT version FROM rbac_policy_state WHERE id = 1',
    );
    return Number(row.version);
  };
  const roleNamesOf = async (userId: string): Promise<string[]> => {
    const rows = await db.query<{ name: string }[]>(
      `SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id
       WHERE ur.user_id = $1 ORDER BY r.name`,
      [userId],
    );
    return rows.map((row) => row.name);
  };
  const unassign = (userId: string, role: string) => async () =>
    db.query<unknown>(
      'DELETE FROM user_roles WHERE user_id = $1 AND role_id = $2',
      [userId, await roleId(role)],
    );
  const assign = (userId: string, role: string) => async () =>
    db.query<unknown>(
      'INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)',
      [userId, await roleId(role)],
    );

  /** A role with an EXPLICIT grant on `rbac` listing exactly `actions` (maybe none). */
  const explicitRbacRole = async (name: string, actions: string[]) => {
    const [role] = await db.query<{ id: string }[]>(
      'INSERT INTO roles (name) VALUES ($1) RETURNING id',
      [name],
    );
    const [grant] = await db.query<{ id: string }[]>(
      `INSERT INTO grants (role_id, permission_id, all_actions)
       SELECT $1, id, false FROM permissions WHERE name = 'rbac' RETURNING id`,
      [role.id],
    );
    for (const action of actions) {
      await db.query(
        `INSERT INTO grant_actions (grant_id, permission_action_id)
         SELECT $1, pa.id FROM permission_actions pa
           JOIN permissions p ON p.id = pa.permission_id
         WHERE p.name = 'rbac' AND pa.name = $2`,
        [grant.id, action],
      );
    }
  };

  describe('bumpVersion', () => {
    it('a write that keeps an admin commits with exactly one version bump', async () => {
      const before = await version();

      expect(await outcome(policyWrite(assign(otherId, 'admin')))).toBe('ok');

      expect(await version()).toBe(before + 1);
      expect(await roleNamesOf(otherId)).toEqual(['admin', 'user']);
    });

    it('refuses to run outside a transaction (Propagation.MANDATORY)', async () => {
      const before = await version();

      await expect(writer.bumpVersion()).rejects.toThrow(/MANDATORY/);
      await expect(writer.assertAdminRemains()).rejects.toThrow(/MANDATORY/);
      expect(await version()).toBe(before);
    });
  });

  describe('assertAdminRemains: who counts as holding rbac@manage', () => {
    it('removing the only admin → 409, and BOTH the data and the version roll back', async () => {
      const before = await version();

      expect(await outcome(policyWrite(unassign(adminId, 'admin')))).toBe(409);

      expect(await roleNamesOf(adminId)).toEqual(['admin']);
      expect(await version()).toBe(before);
    });

    it('another user receiving admin in the same write → allowed', async () => {
      const write = async () => {
        await assign(otherId, 'admin')();
        await unassign(adminId, 'admin')();
      };

      expect(await outcome(policyWrite(write))).toBe('ok');
    });

    it('an INACTIVE holder does not count: a blocked admin → 409', async () => {
      const block = () =>
        db.query('UPDATE users SET status = $1 WHERE id = $2', [
          UserStatus.Blocked,
          adminId,
        ]);

      expect(await outcome(policyWrite(block))).toBe(409);
    });

    it('an explicit grant listing `manage` counts like all_actions', async () => {
      const write = async () => {
        await explicitRbacRole('rbac.manager', ['manage']);
        await assign(otherId, 'rbac.manager')();
        await unassign(adminId, 'admin')();
      };

      expect(await outcome(policyWrite(write))).toBe('ok');
    });

    it('an explicit grant on `rbac` WITHOUT `manage` does not count', async () => {
      const write = async () => {
        await explicitRbacRole('rbac.nothing', []);
        await assign(otherId, 'rbac.nothing')();
        await unassign(adminId, 'admin')();
      };

      expect(await outcome(policyWrite(write))).toBe(409);
    });

    it('all_actions on ANOTHER permission (`users`) does not count', async () => {
      const write = async () => {
        await db.query(
          `UPDATE grants SET all_actions = true
           WHERE role_id = $1`,
          [await roleId('user')],
        );
        await unassign(adminId, 'admin')();
      };

      expect(await outcome(policyWrite(write))).toBe(409);
    });
  });

  describe('row lock: writes run one at a time', () => {
    it('two admins removing EACH OTHER in parallel → exactly one succeeds', async () => {
      // Two admins; each write removes the other one. Without the lock both checks would still
      // see the other admin, both would commit, and nobody would hold rbac@manage (write skew).
      expect(await outcome(policyWrite(assign(otherId, 'admin')))).toBe('ok');

      const results = await Promise.all([
        outcome(policyWrite(unassign(otherId, 'admin'))),
        outcome(policyWrite(unassign(adminId, 'admin'))),
      ]);

      expect([...results].sort()).toEqual([409, 'ok']);
      const holders = await db.query<{ n: string }[]>(
        `SELECT count(*) AS n FROM user_roles WHERE role_id = $1`,
        [await roleId('admin')],
      );
      expect(Number(holders[0].n)).toBe(1);
    });
  });
});
