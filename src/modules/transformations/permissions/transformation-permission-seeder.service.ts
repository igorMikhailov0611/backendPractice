import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { GrantAction } from '@/modules/rbac/entities/grant-action.entity';
import { Grant } from '@/modules/rbac/entities/grant.entity';
import { PermissionAction } from '@/modules/rbac/entities/permission-action.entity';
import { Permission } from '@/modules/rbac/entities/permission.entity';
import { Role } from '@/modules/rbac/entities/role.entity';
import { PolicyWriter } from '@/modules/rbac/policy-writer.service';

import {
  TRANSFORMATION_ACTIONS,
  TRANSFORMATION_ROLE_SEEDS,
  TRANSFORMATIONS_PERMISSION,
} from './transformation-permissions';

export type SeedResult = 'seeded' | 'already_present' | 'user_role_missing';

/**
 * Creates the `transformations` permission and its default grants ONCE (common doc 1.1, step A5).
 *
 * "Once" = while the permission does not exist. When it does, nothing is touched, so a grant an admin
 * removed stays removed after a restart.
 *
 * Startup order: this module imports RbacModule, and Nest runs `onApplicationBootstrap` of imported
 * modules first, so on a first start RbacBootstrapService has already created the roles. A test boots a
 * fresh database to pin that order.
 */
@Injectable()
export class TransformationPermissionSeeder implements OnApplicationBootstrap {
  private readonly logger = new Logger(TransformationPermissionSeeder.name);
  private ready = false;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly policy: PolicyWriter,
  ) {}

  /** A database error propagates and stops the boot, like the RBAC bootstrap. */
  async onApplicationBootstrap(): Promise<void> {
    await this.run();
  }

  /**
   * For readiness: true once the permission is known to exist. Until then every probe tries again, so
   * creating the role `user` later heals the instance without a restart. Never throws.
   *
   * The result is remembered on purpose: if an admin deletes the permission while the app runs, a
   * probe must not bring it back seconds later.
   */
  async ensureReady(): Promise<boolean> {
    if (this.ready) return true;
    try {
      await this.run();
    } catch (error) {
      // The error name only: a driver message can carry SQL parameters.
      this.logger.error(
        `transformations.seed_failed error=${(error as Error)?.name ?? 'unknown'}`,
      );
    }
    return this.ready;
  }

  /** One attempt. Public so e2e tests can repeat it after emptying the tables. */
  async run(): Promise<SeedResult> {
    const result = await this.seed();
    // Only after the transaction committed: a rolled-back seed must not count as ready.
    this.ready = result !== 'user_role_missing';
    if (result === 'user_role_missing') {
      this.logger.warn('transformations.seed_skipped reason=user_role_missing');
    } else {
      this.logger.log(`transformations.seed result=${result}`);
    }
    return result;
  }

  @Transactional()
  private async seed(): Promise<SeedResult> {
    // Same lock as every policy write. Two instances starting together: the second waits here, then
    // finds the permission. Without it both would see "absent" and one would die on UQ_permissions_name.
    await this.policy.lock();
    const { manager } = this.dataSource;

    if (
      await manager.existsBy(Permission, { name: TRANSFORMATIONS_PERMISSION })
    ) {
      return 'already_present';
    }

    const roles = await manager.findBy(Role, {
      name: In(TRANSFORMATION_ROLE_SEEDS.map(({ role }) => role)),
    });
    const roleIds = new Map(roles.map(({ name, id }) => [name, id]));
    // Checked before any write: a permission without its `user` grant would look "already present" on
    // the next start, and `user` would never get it.
    if (
      TRANSFORMATION_ROLE_SEEDS.some(
        ({ role, optional }) => !optional && !roleIds.has(role),
      )
    ) {
      return 'user_role_missing';
    }

    const permission = await manager.save(
      manager.create(Permission, { name: TRANSFORMATIONS_PERMISSION }),
    );
    const actions = await manager.save(
      TRANSFORMATION_ACTIONS.map((name) =>
        manager.create(PermissionAction, { permissionId: permission.id, name }),
      ),
    );

    for (const seed of TRANSFORMATION_ROLE_SEEDS) {
      const roleId = roleIds.get(seed.role);
      if (roleId === undefined) continue; // no `admin` role: allowed by the doc

      const grant = await manager.save(
        manager.create(Grant, {
          roleId,
          permissionId: permission.id,
          allActions: seed.actions === 'all',
        }),
      );
      if (seed.actions !== 'all') {
        const granted: readonly string[] = seed.actions;
        await manager.insert(
          GrantAction,
          actions
            .filter(({ name }) => granted.includes(name))
            .map(({ id }) => ({ grantId: grant.id, permissionActionId: id })),
        );
      }
    }

    // Same transaction as the rows: every instance reloads its policy and sees them together.
    await this.policy.bumpVersion();
    return 'seeded';
  }
}
