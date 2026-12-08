import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { isUniqueViolation } from '@/core/database/postgres-errors';
import { ApiException } from '@/core/http/api-exception';

import { Grant } from '../entities/grant.entity';
import { Role } from '../entities/role.entity';
import { UserRole } from '../entities/user-role.entity';
import { PolicyWriter } from '../policy-writer.service';
import { audited, Written } from './admin-audit';
import { RoleDto } from './dto/role.dto';
import { SaveRoleDto } from './dto/save-role.dto';

/**
 * `/admin/rbac/roles` (rbac doc 1.3.2, spec §3). Every write has the shape from PolicyWriter:
 *   transaction → bumpVersion() (lock) → validate (404) → write (409 on 23505)
 *   → assertAdminRemains() → commit.
 *
 * A role write can't actually break the admin invariant today (it depends on the `rbac` grant and
 * on user_roles, and an in-use role can't be deleted). It is still checked, so every policy write
 * keeps one shape and a later change here can't skip the check by accident.
 */
@Injectable()
export class RolesService {
  private readonly logger = new Logger(RolesService.name);

  constructor(
    @InjectRepository(Role) private readonly roles: Repository<Role>,
    @InjectRepository(Grant) private readonly grants: Repository<Grant>,
    @InjectRepository(UserRole)
    private readonly userRoles: Repository<UserRole>,
    private readonly writer: PolicyWriter,
  ) {}

  /** Read-only: no transaction, no version change. Sorted for a stable output. */
  async list(): Promise<RoleDto[]> {
    const rows = await this.roles.find({ order: { name: 'ASC' } });
    return rows.map((role) => RoleDto.from(role));
  }

  create(actorUserId: string, dto: SaveRoleDto): Promise<RoleDto> {
    return audited(
      this.logger,
      { actorUserId, op: 'create', entity: 'role', successStatus: 201 },
      () => this.createInTransaction(dto),
    );
  }

  replace(
    actorUserId: string,
    roleId: string,
    dto: SaveRoleDto,
  ): Promise<RoleDto> {
    return audited(
      this.logger,
      {
        actorUserId,
        op: 'replace',
        entity: 'role',
        id: roleId,
        successStatus: 200,
      },
      () => this.replaceInTransaction(roleId, dto),
    );
  }

  delete(actorUserId: string, roleId: string): Promise<void> {
    return audited(
      this.logger,
      {
        actorUserId,
        op: 'delete',
        entity: 'role',
        id: roleId,
        successStatus: 204,
      },
      () => this.deleteInTransaction(roleId),
    );
  }

  @Transactional()
  private async createInTransaction(
    dto: SaveRoleDto,
  ): Promise<Written<RoleDto>> {
    const version = await this.writer.bumpVersion();
    const role = await this.saveUniqueName(
      this.roles.create({
        name: dto.name,
        description: dto.description ?? null,
      }),
    );
    await this.writer.assertAdminRemains();
    return { id: role.id, version, value: RoleDto.from(role) };
  }

  @Transactional()
  private async replaceInTransaction(
    roleId: string,
    dto: SaveRoleDto,
  ): Promise<Written<RoleDto>> {
    const version = await this.writer.bumpVersion();
    const role = await this.roles.findOneBy({ id: roleId });
    if (!role) throw roleNotFound();

    // Full replacement: a missing description clears it.
    role.name = dto.name;
    role.description = dto.description ?? null;
    const saved = await this.saveUniqueName(role);

    await this.writer.assertAdminRemains();
    return { id: saved.id, version, value: RoleDto.from(saved) };
  }

  @Transactional()
  private async deleteInTransaction(roleId: string): Promise<Written<void>> {
    const version = await this.writer.bumpVersion();
    if (!(await this.roles.existsBy({ id: roleId }))) throw roleNotFound();

    await this.ensureRoleUnused(roleId);
    await this.roles.delete({ id: roleId });

    await this.writer.assertAdminRemains();
    return { id: roleId, version, value: undefined };
  }

  /**
   * Rbac doc 1.3.2: "Delete a role only when it has no permission grants and no assigned users."
   * This check is the REAL guard for grants: `grants.role_id` is ON DELETE CASCADE, so without it
   * the DELETE would silently drop the role's grants. `user_roles.role_id` is RESTRICT, a second
   * line of defence that would surface as a 500, not a 409.
   * Runs after bumpVersion(), so the policy lock is held: nobody can grant or assign this role
   * between the check and the DELETE.
   */
  private async ensureRoleUnused(roleId: string): Promise<void> {
    // Sequential on purpose: inside the transaction both run on ONE connection, which can't run
    // two statements at once (pg deprecates queueing them, pg@9 will throw).
    const grantsCount = await this.grants.countBy({ roleId });
    const userRolesCount = await this.userRoles.countBy({ roleId });
    if (grantsCount > 0 || userRolesCount > 0) {
      throw new ApiException(
        HttpStatus.CONFLICT,
        'conflict',
        'Role is in use and cannot be deleted',
      );
    }
  }

  /** The DB's unique constraint decides, not a prior SELECT: two parallel creates can't both win. */
  private async saveUniqueName(role: Role): Promise<Role> {
    try {
      return await this.roles.save(role);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'conflict',
          'Role name is already taken',
        );
      }
      throw error;
    }
  }
}

const roleNotFound = (): ApiException =>
  new ApiException(HttpStatus.NOT_FOUND, 'not_found', 'Role not found');
