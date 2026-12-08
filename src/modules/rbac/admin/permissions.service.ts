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
import { PolicyWriter } from '../policy-writer.service';
import { audited, Written } from './admin-audit';
import { PermissionDto } from './dto/permission.dto';
import { SavePermissionDto } from './dto/save-permission.dto';

/** One row of PERMISSION_SELECT. `pg` parses `varchar[]` into a JS array, timestamptz into Date. */
interface PermissionRow {
  id: string;
  name: string;
  description: string | null;
  actions: string[];
  createdAt: Date;
  updatedAt: Date;
}

/**
 * A permission and its sorted action names in ONE statement, so the list never shows a
 * permission next to a half-written action set. FILTER + COALESCE give `{}` (not `{NULL}`)
 * for a permission without actions, which only a broken write could produce.
 */
const PERMISSION_SELECT = `
  SELECT p.id, p.name, p.description,
         p.created_at AS "createdAt", p.updated_at AS "updatedAt",
         COALESCE(
           array_agg(pa.name ORDER BY pa.name) FILTER (WHERE pa.id IS NOT NULL),
           '{}'
         ) AS actions
  FROM permissions p
  LEFT JOIN permission_actions pa ON pa.permission_id = p.id`;

/**
 * `/admin/rbac/permissions` (rbac doc 1.3.3, spec §3). Same write shape as RolesService:
 *   transaction → bumpVersion() → 404 → write (409 on 23505) → assertAdminRemains() → commit.
 *
 * Here the invariant check matters: renaming `rbac`, or removing its `manage` action, would leave
 * nobody able to manage the policy.
 */
@Injectable()
export class PermissionsService {
  private readonly logger = new Logger(PermissionsService.name);

  constructor(
    @InjectRepository(Permission)
    private readonly permissions: Repository<Permission>,
    @InjectRepository(PermissionAction)
    private readonly actions: Repository<PermissionAction>,
    @InjectRepository(Grant) private readonly grants: Repository<Grant>,
    @InjectRepository(GrantAction)
    private readonly grantActions: Repository<GrantAction>,
    private readonly writer: PolicyWriter,
  ) {}

  async list(): Promise<PermissionDto[]> {
    const rows = await this.permissions.query<PermissionRow[]>(
      `${PERMISSION_SELECT} GROUP BY p.id ORDER BY p.name`,
    );
    return rows.map(toDto);
  }

  create(actorUserId: string, dto: SavePermissionDto): Promise<PermissionDto> {
    return audited(
      this.logger,
      { actorUserId, op: 'create', entity: 'permission', successStatus: 201 },
      () => this.createInTransaction(dto),
    );
  }

  replace(
    actorUserId: string,
    permissionId: string,
    dto: SavePermissionDto,
  ): Promise<PermissionDto> {
    return audited(
      this.logger,
      {
        actorUserId,
        op: 'replace',
        entity: 'permission',
        id: permissionId,
        successStatus: 200,
      },
      () => this.replaceInTransaction(permissionId, dto),
    );
  }

  delete(actorUserId: string, permissionId: string): Promise<void> {
    return audited(
      this.logger,
      {
        actorUserId,
        op: 'delete',
        entity: 'permission',
        id: permissionId,
        successStatus: 204,
      },
      () => this.deleteInTransaction(permissionId),
    );
  }

  @Transactional()
  private async createInTransaction(
    dto: SavePermissionDto,
  ): Promise<Written<PermissionDto>> {
    const version = await this.writer.bumpVersion();
    const permission = await this.saveUniqueName(
      this.permissions.create({
        name: dto.name,
        description: dto.description ?? null,
      }),
    );
    await this.insertActions(permission.id, dto.actions);

    await this.writer.assertAdminRemains();
    return {
      id: permission.id,
      version,
      value: await this.readOne(permission.id),
    };
  }

  @Transactional()
  private async replaceInTransaction(
    permissionId: string,
    dto: SavePermissionDto,
  ): Promise<Written<PermissionDto>> {
    const version = await this.writer.bumpVersion();
    const permission = await this.permissions.findOneBy({ id: permissionId });
    if (!permission) throw permissionNotFound();

    permission.name = dto.name;
    permission.description = dto.description ?? null;
    await this.saveUniqueName(permission);

    const actionsChanged = await this.replaceActions(permissionId, dto.actions);
    if (actionsChanged) {
      // The action set is part of the permission: its `updated_at` moves even when name and
      // description didn't (then save() above issued no UPDATE at all).
      await this.permissions.update(permissionId, {
        updatedAt: () => 'now()',
      });
    }

    await this.writer.assertAdminRemains();
    return {
      id: permissionId,
      version,
      value: await this.readOne(permissionId),
    };
  }

  @Transactional()
  private async deleteInTransaction(
    permissionId: string,
  ): Promise<Written<void>> {
    const version = await this.writer.bumpVersion();
    if (!(await this.permissions.existsBy({ id: permissionId }))) {
      throw permissionNotFound();
    }

    // grants.permission_id is ON DELETE CASCADE: without this check the DELETE would silently
    // take every role's grant on this permission with it (rbac doc 1.3.3: "only when no role has a
    // grant for it"). Its actions DO cascade, on purpose: they belong to the permission.
    if (await this.grants.existsBy({ permissionId })) {
      throw new ApiException(
        HttpStatus.CONFLICT,
        'conflict',
        'Permission is granted to a role and cannot be deleted',
      );
    }
    await this.permissions.delete({ id: permissionId });

    await this.writer.assertAdminRemains();
    return { id: permissionId, version, value: undefined };
  }

  /**
   * Diff, not "delete all + insert all": the rows of actions that stay keep their ids, so the
   * explicit grants pointing at them (grant_actions) stay valid. Returns whether anything changed.
   *
   * Rbac doc 1.3.3: "Deleting an action that belongs to a specific role grant returns 409. For a grant
   * of every action, deletion is allowed." An all_actions grant has no grant_actions rows, so
   * "referenced in grant_actions" is exactly "held by an explicit grant".
   */
  private async replaceActions(
    permissionId: string,
    wanted: string[],
  ): Promise<boolean> {
    const current = await this.actions.find({
      where: { permissionId },
      select: { id: true, name: true },
    });
    const currentNames = new Set(current.map((a) => a.name));
    const wantedNames = new Set(wanted);

    const removed = current.filter((a) => !wantedNames.has(a.name));
    const added = wanted.filter((name) => !currentNames.has(name));

    if (removed.length > 0) {
      const removedIds = removed.map((a) => a.id);
      if (
        await this.grantActions.existsBy({ permissionActionId: In(removedIds) })
      ) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'conflict',
          'An action being removed is used by a grant',
        );
      }
      await this.actions.delete({ id: In(removedIds) });
    }
    await this.insertActions(permissionId, added);

    return removed.length > 0 || added.length > 0;
  }

  private async insertActions(
    permissionId: string,
    names: string[],
  ): Promise<void> {
    if (names.length === 0) return;
    await this.actions.insert(names.map((name) => ({ permissionId, name })));
  }

  /** The response is read back from the DB, so it shows exactly what was committed. */
  private async readOne(permissionId: string): Promise<PermissionDto> {
    const [row] = await this.permissions.query<PermissionRow[]>(
      `${PERMISSION_SELECT} WHERE p.id = $1 GROUP BY p.id`,
      [permissionId],
    );
    return toDto(row);
  }

  private async saveUniqueName(permission: Permission): Promise<Permission> {
    try {
      return await this.permissions.save(permission);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'conflict',
          'Permission name is already taken',
        );
      }
      throw error;
    }
  }
}

const toDto = (row: PermissionRow): PermissionDto => ({
  id: row.id,
  name: row.name,
  description: row.description,
  actions: row.actions,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const permissionNotFound = (): ApiException =>
  new ApiException(HttpStatus.NOT_FOUND, 'not_found', 'Permission not found');
