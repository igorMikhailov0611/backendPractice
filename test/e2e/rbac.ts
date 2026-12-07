import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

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
