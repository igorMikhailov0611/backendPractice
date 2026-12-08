import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { Propagation, Transactional } from 'typeorm-transactional';

import { Role } from './entities/role.entity';
import { PolicyWriter } from './policy-writer.service';
import { USER_ROLE } from './rbac-bootstrap';

/**
 * Gives a newly ACTIVE user the default role `user` (plan B "Default `user` role", rbac doc 1.1).
 * Called by registration in the same transaction as the activation, so "active without a role"
 * never becomes visible to anyone: both commit together or neither does.
 */
@Injectable()
export class RoleAssignment {
  private readonly logger = new Logger(RoleAssignment.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly writer: PolicyWriter,
  ) {}

  /**
   * MANDATORY: throws if the caller has no open transaction. The policy lock would otherwise be
   * released at the end of its own statement and protect nothing.
   *
   * Returns false when the role `user` does not exist yet (bootstrap not run): the bootstrap will
   * assign it later to every active user without a role.
   */
  @Transactional({ propagation: Propagation.MANDATORY })
  async assignDefaultRole(userId: string): Promise<boolean> {
    // Patched by typeorm-transactional: this is the CALLER's transaction, not a new connection.
    const manager = this.dataSource.manager;

    // Lock BEFORE reading the role: orders us against a concurrent bootstrap (Step 6).
    // No bump yet: if the role is missing nothing changes, and no process should reload.
    await this.writer.lock();

    const roleId = await this.findDefaultRoleId(manager);

    if (!roleId) {
      this.logger.warn(
        `rbac.default_role_skipped reason=not_bootstrapped userId=${userId}`,
      );
      return false;
    }

    await this.insertUserRole(manager, userId, roleId);
    await this.writer.bumpVersion();

    this.logger.log(`rbac.default_role_assigned userId=${userId}`);
    return true;
  }

  private async findDefaultRoleId(
    manager: EntityManager,
  ): Promise<string | null> {
    const role = await manager.findOne(Role, {
      where: { name: USER_ROLE },
      select: { id: true },
    });
    return role?.id ?? null;
  }

  /** ON CONFLICT DO NOTHING: assigning a role the user already holds is not an error. */
  private async insertUserRole(
    manager: EntityManager,
    userId: string,
    roleId: string,
  ): Promise<void> {
    await manager.query(
      `INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [userId, roleId],
    );
  }
}
