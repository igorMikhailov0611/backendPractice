import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { ApiException } from '@/core/http/api-exception';
import { isUnderDeletion, User } from '@/modules/users/entities/user.entity';

import { Role } from '../entities/role.entity';
import { UserRole } from '../entities/user-role.entity';
import { PolicyWriter } from '../policy-writer.service';
import { audited, Written } from './admin-audit';
import { ReplaceUserRolesDto } from './dto/replace-user-roles.dto';
import { UserRolesDto } from './dto/user-roles.dto';

/**
 * `/admin/rbac/users/{userId}/roles` (rbac doc 1.3.5). Same write shape as the other admin services:
 *   transaction → bumpVersion() → 404 (user, roles) → delete + insert links
 *   → assertAdminRemains() → commit.
 *
 * This is the write most likely to trip the admin invariant: `roleIds: []` on the last admin,
 * including an admin removing their own `admin` role, is rolled back with 409.
 */
@Injectable()
export class UserRolesService {
  private readonly logger = new Logger(UserRolesService.name);

  constructor(
    @InjectRepository(UserRole)
    private readonly userRoles: Repository<UserRole>,
    @InjectRepository(Role) private readonly roles: Repository<Role>,
    // The repository, not UsersService: UsersModule imports RbacModule (GET /users/{id} needs the
    // ownership check), so RbacModule must not import UsersModule back.
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly writer: PolicyWriter,
  ) {}

  /** "Return the role identifiers of an existing user": any status, 404 only if there is no row. */
  async get(userId: string): Promise<UserRolesDto> {
    await this.assertUserExists(userId);
    return { userId, roleIds: await this.readRoleIds(userId) };
  }

  replace(
    actorUserId: string,
    userId: string,
    dto: ReplaceUserRolesDto,
  ): Promise<UserRolesDto> {
    return audited(
      this.logger,
      {
        actorUserId,
        op: 'replace',
        entity: 'user_roles',
        id: userId,
        successStatus: 200,
      },
      () => this.replaceInTransaction(userId, dto),
    );
  }

  @Transactional()
  private async replaceInTransaction(
    userId: string,
    dto: ReplaceUserRolesDto,
  ): Promise<Written<UserRolesDto>> {
    const version = await this.writer.bumpVersion();
    await this.assertUserAssignable(userId);
    await this.assertRolesExist(dto.roleIds);

    // Full replacement: nothing references user_roles rows, so drop them all and insert the new set.
    await this.userRoles.delete({ userId });
    if (dto.roleIds.length > 0) {
      await this.userRoles.insert(
        dto.roleIds.map((roleId) => ({ userId, roleId })),
      );
    }

    await this.writer.assertAdminRemains();
    return {
      id: userId,
      version,
      value: { userId, roleIds: await this.readRoleIds(userId) },
    };
  }

  /** `SELECT EXISTS(…)`: no row data at all, so no hash or email is ever loaded for this check. */
  private async assertUserExists(userId: string): Promise<void> {
    if (!(await this.users.existsBy({ id: userId }))) {
      throw notFound('User');
    }
  }

  /**
   * 404 for no row; 409 for an account being deleted or already deleted (deletion doc "Dependencies":
   * "assigning a role checks that user's status again under the shared lock"). Read AFTER
   * `bumpVersion()` took the policy lock, which deletion acceptance also takes first: either the
   * deletion committed before us (we see `deleting` → 409), or it waits for us and then drops the
   * roles we wrote. A role can never survive on a deleted account.
   */
  private async assertUserAssignable(userId: string): Promise<void> {
    const user = await this.users.findOne({
      where: { id: userId },
      select: { id: true, status: true },
    });
    if (!user) {
      throw notFound('User');
    }
    if (isUnderDeletion(user.status)) {
      throw new ApiException(
        HttpStatus.CONFLICT,
        'conflict',
        'Roles cannot be assigned to an account that is being deleted',
      );
    }
  }

  /**
   * Rbac doc 1.3.5: "Every value in `roleIds` must exist". 1.4: "the role … from the administrative
   * operation was not found" → 404. The DTO already made the ids unique and lowercase.
   */
  private async assertRolesExist(roleIds: string[]): Promise<void> {
    if (roleIds.length === 0) return;
    const existingRoles = await this.roles.find({
      where: { id: In(roleIds) },
      select: { id: true },
    });
    const existingRoleIds = new Set(existingRoles.map((r) => r.id));
    const missingRoleIds = roleIds.filter((id) => !existingRoleIds.has(id));
    if (missingRoleIds.length > 0) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'not_found',
        `Roles not found: ${missingRoleIds.join(', ')}`,
      );
    }
  }

  private async readRoleIds(userId: string): Promise<string[]> {
    const rows = await this.userRoles.find({
      where: { userId },
      select: { roleId: true },
      order: { roleId: 'ASC' },
    });
    return rows.map((r) => r.roleId);
  }
}

const notFound = (what: 'User' | 'Role'): ApiException =>
  new ApiException(HttpStatus.NOT_FOUND, 'not_found', `${what} not found`);
