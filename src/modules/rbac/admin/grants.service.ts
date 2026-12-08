import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { isUniqueViolation } from '@/core/database/postgres-errors';
import { ApiException } from '@/core/http/api-exception';

import { GrantAction } from '../entities/grant-action.entity';
import { Grant } from '../entities/grant.entity';
import { PermissionAction } from '../entities/permission-action.entity';
import { Permission } from '../entities/permission.entity';
import { Role } from '../entities/role.entity';
import { PolicyWriter } from '../policy-writer.service';
import { audited, Written } from './admin-audit';
import { GrantDto } from './dto/grant.dto';
import { SaveGrantDto } from './dto/save-grant.dto';

/** One row of GRANT_SELECT. */
type GrantRow = GrantDto;

/**
 * A grant and its sorted action names in ONE statement. An all_actions grant has no grant_actions
 * rows, so its `actions` comes out as `{}`: exactly the `{ allActions: true, actions: [] }` shape.
 */
const GRANT_SELECT = `
  SELECT g.id, g.role_id AS "roleId", g.permission_id AS "permissionId",
         g.all_actions AS "allActions",
         g.created_at AS "createdAt", g.updated_at AS "updatedAt",
         COALESCE(
           array_agg(pa.name ORDER BY pa.name) FILTER (WHERE pa.id IS NOT NULL),
           '{}'
         ) AS actions
  FROM grants g
  LEFT JOIN grant_actions ga ON ga.grant_id = g.id
  LEFT JOIN permission_actions pa ON pa.id = ga.permission_action_id`;

/**
 * `/admin/rbac/grants` (rbac doc 1.3.4, spec §3). Same write shape as roles and permissions:
 *   transaction → bumpVersion() → 404 (grant, role, permission) → 400 (unknown action)
 *   → write (409 on the role+permission pair) → assertAdminRemains() → commit.
 *
 * This is where the admin invariant bites most often: deleting `admin`'s grant on `rbac`, or
 * replacing it with an explicit list without `manage`, is rolled back with 409.
 */
@Injectable()
export class GrantsService {
  private readonly logger = new Logger(GrantsService.name);

  constructor(
    @InjectRepository(Grant) private readonly grants: Repository<Grant>,
    @InjectRepository(GrantAction)
    private readonly grantActions: Repository<GrantAction>,
    @InjectRepository(Role) private readonly roles: Repository<Role>,
    @InjectRepository(Permission)
    private readonly permissions: Repository<Permission>,
    @InjectRepository(PermissionAction)
    private readonly actions: Repository<PermissionAction>,
    private readonly writer: PolicyWriter,
  ) {}

  /** Oldest first, id as a tie-breaker: a stable order without exposing anything new. */
  async list(): Promise<GrantDto[]> {
    return this.grants.query<GrantRow[]>(
      `${GRANT_SELECT} GROUP BY g.id ORDER BY g.created_at, g.id`,
    );
  }

  create(actorUserId: string, dto: SaveGrantDto): Promise<GrantDto> {
    return audited(
      this.logger,
      { actorUserId, op: 'create', entity: 'grant', successStatus: 201 },
      () => this.createInTransaction(dto),
    );
  }

  replace(
    actorUserId: string,
    grantId: string,
    dto: SaveGrantDto,
  ): Promise<GrantDto> {
    return audited(
      this.logger,
      {
        actorUserId,
        op: 'replace',
        entity: 'grant',
        id: grantId,
        successStatus: 200,
      },
      () => this.replaceInTransaction(grantId, dto),
    );
  }

  delete(actorUserId: string, grantId: string): Promise<void> {
    return audited(
      this.logger,
      {
        actorUserId,
        op: 'delete',
        entity: 'grant',
        id: grantId,
        successStatus: 204,
      },
      () => this.deleteInTransaction(grantId),
    );
  }

  @Transactional()
  private async createInTransaction(
    dto: SaveGrantDto,
  ): Promise<Written<GrantDto>> {
    const version = await this.writer.bumpVersion();
    const actionIds = await this.validateReferences(dto);

    const grant = await this.saveUniquePair(
      this.grants.create({
        roleId: dto.roleId,
        permissionId: dto.permissionId,
        allActions: actionIds.length === 0,
      }),
    );
    await this.insertGrantActions(grant.id, actionIds);

    await this.writer.assertAdminRemains();
    return { id: grant.id, version, value: await this.readOne(grant.id) };
  }

  @Transactional()
  private async replaceInTransaction(
    grantId: string,
    dto: SaveGrantDto,
  ): Promise<Written<GrantDto>> {
    const version = await this.writer.bumpVersion();
    const grant = await this.grants.findOneBy({ id: grantId });
    if (!grant) throw notFound('Grant');
    const actionIds = await this.validateReferences(dto);

    grant.roleId = dto.roleId;
    grant.permissionId = dto.permissionId;
    grant.allActions = actionIds.length === 0;
    await this.saveUniquePair(grant);

    // Replace the action links wholesale: nothing references grant_actions rows, and if the
    // permission changed, the old links point at the OLD permission's actions anyway.
    await this.grantActions.delete({ grantId });
    await this.insertGrantActions(grantId, actionIds);
    // The action list is part of the grant: move updated_at even when save() changed no column.
    await this.grants.update(grantId, { updatedAt: () => 'now()' });

    await this.writer.assertAdminRemains();
    return { id: grantId, version, value: await this.readOne(grantId) };
  }

  @Transactional()
  private async deleteInTransaction(grantId: string): Promise<Written<void>> {
    const version = await this.writer.bumpVersion();
    if (!(await this.grants.existsBy({ id: grantId }))) {
      throw notFound('Grant');
    }

    // grant_actions rows go with it (ON DELETE CASCADE): they belong to this grant only.
    await this.grants.delete({ id: grantId });

    await this.writer.assertAdminRemains();
    return { id: grantId, version, value: undefined };
  }

  /**
   * 404 for a missing role or permission (rbac doc 1.4: "the role, permission … from the
   * administrative operation was not found"), then the action names → ids (400 if unknown).
   * Returns `[]` for "all actions".
   */
  private async validateReferences(dto: SaveGrantDto): Promise<string[]> {
    if (!(await this.roles.existsBy({ id: dto.roleId }))) {
      throw notFound('Role');
    }
    if (!(await this.permissions.existsBy({ id: dto.permissionId }))) {
      throw notFound('Permission');
    }
    return this.resolveActionIds(dto.permissionId, dto.actions ?? []);
  }

  /**
   * Rbac doc 1.3.4: "A non-empty array contains only unique actions from `permission_actions`".
   * 1.4: "an action that does not belong to the permission" is **400**.
   * The DTO already made the names unique and normalized; here only existence is checked.
   */
  private async resolveActionIds(
    permissionId: string,
    names: string[],
  ): Promise<string[]> {
    if (names.length === 0) return [];

    const rows = await this.actions.find({
      where: { permissionId, name: In(names) },
      select: { id: true, name: true },
    });

    if (rows.length !== names.length) {
      const foundNames = new Set(rows.map((r) => r.name));
      const missing = names.filter((n) => !foundNames.has(n));
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'bad_request',
        `Unknown action(s) for this permission: ${missing.join(', ')}`,
      );
    }

    return rows.map((r) => r.id);
  }

  private async insertGrantActions(
    grantId: string,
    actionIds: string[],
  ): Promise<void> {
    if (actionIds.length === 0) return;
    await this.grantActions.insert(
      actionIds.map((permissionActionId) => ({ grantId, permissionActionId })),
    );
  }

  private async readOne(grantId: string): Promise<GrantDto> {
    const [row] = await this.grants.query<GrantRow[]>(
      `${GRANT_SELECT} WHERE g.id = $1 GROUP BY g.id`,
      [grantId],
    );
    return row;
  }

  /** UQ_grants_role_permission decides: "One grant is allowed for a single roleId + permissionId pair". */
  private async saveUniquePair(grant: Grant): Promise<Grant> {
    try {
      return await this.grants.save(grant);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'conflict',
          'This role already has a grant for this permission',
        );
      }
      throw error;
    }
  }
}

const notFound = (what: 'Grant' | 'Role' | 'Permission'): ApiException =>
  new ApiException(HttpStatus.NOT_FOUND, 'not_found', `${what} not found`);
