import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { User, UserStatus } from '@/modules/users/entities/user.entity';

import { GrantAction } from './entities/grant-action.entity';
import { Grant } from './entities/grant.entity';
import { PermissionAction } from './entities/permission-action.entity';
import { Permission } from './entities/permission.entity';
import { Role } from './entities/role.entity';
import { UserRole } from './entities/user-role.entity';
import { PolicyLoader } from './policy-loader.service';
import {
  ADMIN_ROLE,
  BootstrapDecision,
  decideBootstrap,
  SEED_PERMISSIONS,
  SEED_ROLES,
  USER_ROLE,
} from './rbac-bootstrap';
import { RbacService } from './rbac.service';

export type BootstrapResult =
  | Exclude<BootstrapDecision, { run: true }>
  | { run: true; version: number };

/**
 * The RBAC initial load (rbac doc 1.1, plan B "Bootstrap"). No HTTP route: it runs only from
 * the startup hook ("the load has no public operation").
 *
 * Nest awaits `onApplicationBootstrap` before `app.listen()` accepts connections, and migrations
 * already ran during module init, so no request can see a half-seeded policy.
 */
@Injectable()
export class RbacBootstrapService implements OnApplicationBootstrap {
  private readonly logger = new Logger(RbacBootstrapService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    private readonly loader: PolicyLoader,
    private readonly rbac: RbacService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // A seed failure (e.g. a DB error) propagates and stops the boot: nothing was committed,
    // the next start tries again. A snapshot failure does not (see loadInitialSnapshot).
    await this.run();
    await this.rbac.loadInitialSnapshot();
  }

  /** One attempt at the initial load. Public so the e2e test can run it again with another env. */
  async run(): Promise<BootstrapResult> {
    const adminUserId = this.config.get('RBAC_BOOTSTRAP_ADMIN_USER_ID') ?? '';

    const result = await this.dataSource.transaction(
      async (manager): Promise<BootstrapResult> => {
        // The same row lock every policy write takes (Step 7). Two instances starting together:
        // the second one waits here, then sees non-empty tables and skips. Without it both would
        // see "empty" and the slower one would die on UQ_roles_name (check-then-act race).
        await manager.query(
          'SELECT id FROM rbac_policy_state WHERE id = 1 FOR UPDATE',
        );

        const rbacEmpty =
          (await manager.count(Role)) === 0 &&
          (await manager.count(Permission)) === 0;
        const adminUser = adminUserId
          ? await manager.findOne(User, {
              where: { id: adminUserId },
              select: { id: true, status: true },
            })
          : null;

        const decision = decideBootstrap({
          rbacEmpty,
          adminUserId,
          adminUserStatus: adminUser?.status ?? null,
        });
        if (!decision.run) return decision;

        await this.seed(manager, adminUserId);
        // Bumped in the SAME transaction: a process that sees the new version sees the rows too.
        await manager.query(
          'UPDATE rbac_policy_state SET version = version + 1, updated_at = now() WHERE id = 1',
        );
        return { run: true, version: await this.loader.readVersion(manager) };
      },
    );

    if (result.run) {
      this.logger.log(`rbac.bootstrap_done version=${result.version}`);
    } else if (result.reason === 'already_initialized') {
      // The normal case on every start after the first one: not a warning.
      this.logger.log(`rbac.bootstrap_skipped reason=${result.reason}`);
    } else {
      this.logger.warn(`rbac.bootstrap_skipped reason=${result.reason}`);
    }
    return result;
  }

  /** Inserts the catalog, the two roles, their grants and the role assignments. */
  private async seed(
    manager: EntityManager,
    adminUserId: string,
  ): Promise<void> {
    /** permission name → id, and permission name → (action name → id). */
    const permissionIds = new Map<string, string>();
    const actionIds = new Map<string, Map<string, string>>();

    for (const [name, actions] of Object.entries(SEED_PERMISSIONS)) {
      const permission = await manager.save(
        manager.create(Permission, { name }),
      );
      const rows = await manager.save(
        actions.map((action) =>
          manager.create(PermissionAction, {
            permissionId: permission.id,
            name: action,
          }),
        ),
      );
      permissionIds.set(name, permission.id);
      actionIds.set(name, new Map(rows.map((row) => [row.name, row.id])));
    }

    const roleIds = new Map<string, string>();
    for (const [roleName, grants] of Object.entries(SEED_ROLES)) {
      const role = await manager.save(manager.create(Role, { name: roleName }));
      roleIds.set(roleName, role.id);

      for (const [permissionName, grant] of Object.entries(grants)) {
        const saved = await manager.save(
          manager.create(Grant, {
            roleId: role.id,
            permissionId: permissionIds.get(permissionName),
            allActions: grant === 'all',
          }),
        );
        if (grant !== 'all') {
          await manager.insert(
            GrantAction,
            grant.map((action) => ({
              grantId: saved.id,
              permissionActionId: actionIds.get(permissionName)?.get(action),
            })),
          );
        }
      }
    }

    await manager.insert(UserRole, {
      userId: adminUserId,
      roleId: roleIds.get(ADMIN_ROLE),
    });
    // "Every already existing user who has no roles receives `user`" (rbac doc 1.1). Only ACTIVE
    // users: a `pending` user gets the role at activation (Step 6), never before.
    await manager.query(
      `INSERT INTO user_roles (user_id, role_id)
       SELECT u.id, $1 FROM users u
       WHERE u.status = $2
         AND NOT EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id)`,
      [roleIds.get(USER_ROLE), UserStatus.Active],
    );
  }
}
