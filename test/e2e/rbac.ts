import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { Config } from '@/core/config/config.types';
import { RbacBootstrapService } from '@/modules/rbac/rbac-bootstrap.service';

/**
 * Gives `userId` exactly `permission@action` through a test role `e2e.<permission>.<action>`,
 * straight in SQL (the admin API arrives in Steps 8–11). Idempotent: every insert is an upsert.
 *
 * Bumps `rbac_policy_state.version` in the same transaction, like every real policy write must,
 * so RbacService sees a new version on the next request and reloads its snapshot.
 */
export async function grantPermission(
  app: NestFastifyApplication,
  userId: string,
  permission: string,
  action: string,
): Promise<void> {
  await app.get(DataSource).transaction(async (manager) => {
    const one = async (sql: string, params: unknown[]): Promise<string> => {
      const rows = await manager.query<{ id: string }[]>(sql, params);
      return rows[0].id;
    };

    // `DO UPDATE SET name = EXCLUDED.name` (a no-op) instead of DO NOTHING, so RETURNING
    // also gives the id of a row that already existed.
    const permissionId = await one(
      `INSERT INTO permissions (name) VALUES ($1)
       ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [permission],
    );
    const actionId = await one(
      `INSERT INTO permission_actions (permission_id, name) VALUES ($1, $2)
       ON CONFLICT (permission_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [permissionId, action],
    );
    const roleId = await one(
      `INSERT INTO roles (name) VALUES ($1)
       ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [`e2e.${permission}.${action}`],
    );
    const grantId = await one(
      `INSERT INTO grants (role_id, permission_id, all_actions) VALUES ($1, $2, false)
       ON CONFLICT (role_id, permission_id) DO UPDATE SET all_actions = false RETURNING id`,
      [roleId, permissionId],
    );
    await manager.query(
      `INSERT INTO grant_actions (grant_id, permission_action_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [grantId, actionId],
    );
    await manager.query(
      `INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [userId, roleId],
    );
    await manager.query(
      'UPDATE rbac_policy_state SET version = version + 1 WHERE id = 1',
    );
  });
}

export interface SeededRbac {
  adminRoleId: string;
  userRoleId: string;
}

/**
 * Runs the real RBAC bootstrap (plan Step 5) with `adminUserId` as the first admin, on a database
 * that `resetDatabase` has just emptied. Afterwards: `admin` (rbac + users, all actions) for that
 * user, `user` for every other active user, and a new policy version.
 *
 * The bootstrap reads RBAC_BOOTSTRAP_ADMIN_USER_ID from ConfigService. Instead of a second jest
 * spy (layering one on an existing overrideConfig spy makes it call itself), `get` is shadowed for
 * the duration of the call only and restored in `finally`, so every other value a test has
 * overridden keeps working, and nothing leaks into the next test.
 */
export async function seedRbac(
  app: NestFastifyApplication,
  adminUserId: string,
): Promise<SeededRbac> {
  const config = app.get(ConfigService);
  // Whatever `get` does right now (the real method, or an overrideConfig spy), bound to config.
  const read = config.get.bind(config) as (key: keyof Config) => string;
  // A spy is an OWN property of the instance; the real method lives on the prototype.
  const ownGet = Object.getOwnPropertyDescriptor(config, 'get');
  Object.defineProperty(config, 'get', {
    configurable: true,
    writable: true,
    value: (key: keyof Config): string =>
      key === 'RBAC_BOOTSTRAP_ADMIN_USER_ID' ? adminUserId : read(key),
  });

  let result: Awaited<ReturnType<RbacBootstrapService['run']>>;
  try {
    result = await app.get(RbacBootstrapService).run();
  } finally {
    if (ownGet) Object.defineProperty(config, 'get', ownGet);
    else Reflect.deleteProperty(config, 'get');
  }
  if (!result.run) {
    throw new Error(`seedRbac: bootstrap did not run (${result.reason})`);
  }

  const rows = await app
    .get(DataSource)
    .query<
      { id: string; name: string }[]
    >(`SELECT id, name FROM roles WHERE name IN ('admin', 'user')`);
  const idOf = (name: string) => rows.find((r) => r.name === name)!.id;
  return { adminRoleId: idOf('admin'), userRoleId: idOf('user') };
}
