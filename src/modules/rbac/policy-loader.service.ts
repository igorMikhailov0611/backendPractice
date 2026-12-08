import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';

import { GrantAction } from './entities/grant-action.entity';
import { Grant } from './entities/grant.entity';
import { PermissionAction } from './entities/permission-action.entity';
import { Permission } from './entities/permission.entity';
import { RbacPolicyState } from './entities/rbac-policy-state.entity';
import { UserRole } from './entities/user-role.entity';
import { buildSnapshot, PolicySnapshot } from './policy-snapshot';

/** The singleton row's id (CHECK `id = 1` in the migration). */
const POLICY_STATE_ID = 1;

/**
 * Database side of the snapshot (plan A2). Two operations:
 * - `readVersion()`: the cheap per-request check, one row by primary key;
 * - `load()`: the full graph read, only when the version changed.
 *
 * It holds no state: caching and single-flight live in RbacService.
 */
@Injectable()
export class PolicyLoader {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** `SELECT version FROM rbac_policy_state WHERE id = 1`. Throws if the DB is down or the row is missing. */
  async readVersion(
    manager: EntityManager = this.dataSource.manager,
  ): Promise<number> {
    const state = await manager.findOne(RbacPolicyState, {
      where: { id: POLICY_STATE_ID },
      select: { id: true, version: true },
    });
    if (!state) {
      throw new Error('rbac_policy_state row is missing');
    }
    // `bigint` arrives as a string (see the entity). The only place it is converted.
    return Number(state.version);
  }

  /**
   * Reads the version and every table inside ONE `REPEATABLE READ` read-only transaction.
   * Postgres then answers all six SELECTs from the same point in time. Without it, an admin
   * commit landing between two SELECTs could produce a mix of old grants and new actions,
   * labelled with a version that matches neither.
   */
  load(): Promise<PolicySnapshot> {
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      await manager.query('SET TRANSACTION READ ONLY');

      // One after another: a transaction is ONE connection, and a connection runs one statement
      // at a time. Promise.all only queued them inside `pg` (deprecated, an error in pg@9).
      const version = await this.readVersion(manager);
      const permissions = await manager.find(Permission, {
        select: { id: true, name: true },
      });
      const permissionActions = await manager.find(PermissionAction, {
        select: { id: true, permissionId: true, name: true },
      });
      const grants = await manager.find(Grant, {
        select: {
          id: true,
          roleId: true,
          permissionId: true,
          allActions: true,
        },
      });
      const grantActions = await manager.find(GrantAction);
      const userRoles = await manager.find(UserRole);

      return buildSnapshot({
        version,
        permissions,
        permissionActions,
        grants,
        grantActions,
        userRoles,
      });
    });
  }
}
