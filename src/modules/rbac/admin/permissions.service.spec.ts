import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { In, QueryFailedError } from 'typeorm';

import { ApiException } from '@/core/http/api-exception';

import { GrantAction } from '../entities/grant-action.entity';
import { Grant } from '../entities/grant.entity';
import { PermissionAction } from '../entities/permission-action.entity';
import { Permission } from '../entities/permission.entity';
import { PolicyWriter } from '../policy-writer.service';
import { PermissionsService } from './permissions.service';

// @Transactional() needs a real DataSource: a no-op here. Rollback of data AND version is
// proven against Postgres in test/admin-permissions.e2e-spec.ts.
jest.mock('typeorm-transactional', () => ({
  ...jest.requireActual<object>('typeorm-transactional'),
  Transactional: () => () => undefined,
}));

const ACTOR = 'actor-1';
const PERM_ID = 'perm-1';
const NOW = new Date('2026-12-08T10:00:00Z');

const stored = (over: Partial<Permission> = {}): Permission => ({
  id: PERM_ID,
  name: 'reports',
  description: null,
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});
/** What PERMISSION_SELECT returns for one permission. */
const row = (actions: string[], over: Record<string, unknown> = {}) => ({
  id: PERM_ID,
  name: 'reports',
  description: null,
  createdAt: NOW,
  updatedAt: NOW,
  actions,
  ...over,
});

const uniqueViolation = () =>
  new QueryFailedError(
    'INSERT',
    [],
    Object.assign(new Error('dup'), { code: '23505' }),
  );

/** The status + code of the ApiException the promise rejects with. */
const failure = async (p: Promise<unknown>) => {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof ApiException)) {
    throw new Error(`not an ApiException: ${String(error)}`);
  }
  return { status: error.getStatus(), code: error.code };
};

describe('PermissionsService', () => {
  let service: PermissionsService;
  /** Every step in order: the ORDER is PolicyWriter's contract. */
  let calls: string[];
  let logs: string[];

  const permissions = {
    query: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    findOneBy: jest.fn(),
    existsBy: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  };
  const actions = { find: jest.fn(), delete: jest.fn(), insert: jest.fn() };
  const grants = { existsBy: jest.fn() };
  const grantActions = { existsBy: jest.fn() };
  const writer = { bumpVersion: jest.fn(), assertAdminRemains: jest.fn() };

  const track =
    <T>(label: string, value: T) =>
    () => {
      calls.push(label);
      return Promise.resolve(value);
    };

  /** The current action rows of the permission, as `actions.find` returns them. */
  const currentActions = (...names: string[]) =>
    actions.find.mockImplementation(
      track(
        'findActions',
        names.map((name) => ({ id: `id-${name}`, name })),
      ),
    );

  beforeEach(async () => {
    jest.resetAllMocks();
    calls = [];
    logs = [];

    writer.bumpVersion.mockImplementation(track('bump', 7));
    writer.assertAdminRemains.mockImplementation(
      track('assertAdmin', undefined),
    );
    permissions.create.mockImplementation((v: Partial<Permission>) => v);
    permissions.save.mockImplementation((p: Partial<Permission>) => {
      calls.push('save');
      return Promise.resolve({ ...stored(), ...p });
    });
    permissions.findOneBy.mockImplementation(track('find', stored()));
    permissions.existsBy.mockImplementation(track('exists', true));
    permissions.update.mockImplementation(track('touch', undefined));
    permissions.delete.mockImplementation(track('delete', undefined));
    permissions.query.mockImplementation(track('read', [row(['read'])]));
    actions.delete.mockImplementation(track('deleteActions', undefined));
    actions.insert.mockImplementation(track('insertActions', undefined));
    currentActions('read');
    grants.existsBy.mockResolvedValue(false);
    grantActions.existsBy.mockResolvedValue(false);

    const moduleRef = await Test.createTestingModule({
      providers: [
        PermissionsService,
        { provide: getRepositoryToken(Permission), useValue: permissions },
        { provide: getRepositoryToken(PermissionAction), useValue: actions },
        { provide: getRepositoryToken(Grant), useValue: grants },
        { provide: getRepositoryToken(GrantAction), useValue: grantActions },
        { provide: PolicyWriter, useValue: writer },
      ],
    }).compile();
    service = moduleRef.get(PermissionsService);

    const capture = (m: unknown) => {
      logs.push(String(m));
    };
    jest.spyOn(Logger.prototype, 'log').mockImplementation(capture);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('list', () => {
    it('one grouped query, mapped to the 6-field DTO, no version bump', async () => {
      permissions.query.mockResolvedValue([row(['export', 'read'])]);

      await expect(service.list()).resolves.toEqual([
        {
          id: PERM_ID,
          name: 'reports',
          description: null,
          actions: ['export', 'read'],
          createdAt: NOW,
          updatedAt: NOW,
        },
      ]);
      expect(permissions.query).toHaveBeenCalledTimes(1);
      const [sql] = permissions.query.mock.calls[0] as [string];
      expect(sql).toMatch(/ORDER BY p\.name$/);
      expect(writer.bumpVersion).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('bump → save → insert actions → assertAdmin → read back; logs result=201', async () => {
      permissions.query.mockImplementation(
        track('read', [row(['export', 'read'])]),
      );

      const result = await service.create(ACTOR, {
        name: 'reports',
        actions: ['read', 'export'],
      });

      expect(calls).toEqual([
        'bump',
        'save',
        'insertActions',
        'assertAdmin',
        'read',
      ]);
      expect(permissions.create).toHaveBeenCalledWith({
        name: 'reports',
        description: null,
      });
      expect(actions.insert).toHaveBeenCalledWith([
        { permissionId: PERM_ID, name: 'read' },
        { permissionId: PERM_ID, name: 'export' },
      ]);
      expect(result.actions).toEqual(['export', 'read']);
      expect(logs).toEqual([
        `rbac.admin actorUserId=${ACTOR} op=create entity=permission id=${PERM_ID} version=7 result=201`,
      ]);
    });

    it('name taken (23505) → 409, no actions inserted, logs result=409 version=-', async () => {
      permissions.save.mockRejectedValue(uniqueViolation());

      expect(
        await failure(service.create(ACTOR, { name: 'users', actions: ['x'] })),
      ).toEqual({ status: 409, code: 'conflict' });
      expect(actions.insert).not.toHaveBeenCalled();
      expect(logs).toEqual([
        `rbac.admin actorUserId=${ACTOR} op=create entity=permission id=- version=- result=409`,
      ]);
    });

    it('a failing invariant check → its 409 propagates', async () => {
      writer.assertAdminRemains.mockRejectedValue(
        new ApiException(409, 'conflict', 'last admin'),
      );

      expect(
        (await failure(service.create(ACTOR, { name: 'r', actions: ['a'] })))
          .status,
      ).toBe(409);
    });
  });

  describe('replace: the action diff', () => {
    const replace = (wanted: string[], over: object = {}) =>
      service.replace(ACTOR, PERM_ID, {
        name: 'reports',
        actions: wanted,
        ...over,
      });

    it('same set → no delete, no insert, no touch; still bump + assertAdmin', async () => {
      currentActions('read', 'export');

      await replace(['export', 'read']);

      expect(calls).toEqual([
        'bump',
        'find',
        'save',
        'findActions',
        'assertAdmin',
        'read',
      ]);
    });

    it('deletes ONLY the removed rows and inserts ONLY the new names (kept rows keep their ids)', async () => {
      currentActions('read', 'export', 'share');

      await replace(['read', 'archive']);

      expect(actions.delete).toHaveBeenCalledWith({
        id: In(['id-export', 'id-share']),
      });
      expect(actions.insert).toHaveBeenCalledWith([
        { permissionId: PERM_ID, name: 'archive' },
      ]);
      expect(calls).toEqual([
        'bump',
        'find',
        'save',
        'findActions',
        'deleteActions',
        'insertActions',
        'touch',
        'assertAdmin',
        'read',
      ]);
    });

    it('checks grant_actions for exactly the removed ids', async () => {
      currentActions('read', 'export');

      await replace(['read']);

      expect(grantActions.existsBy).toHaveBeenCalledWith({
        permissionActionId: In(['id-export']),
      });
    });

    it('only additions → no grant check, no delete', async () => {
      currentActions('read');

      await replace(['read', 'export']);

      expect(grantActions.existsBy).not.toHaveBeenCalled();
      expect(actions.delete).not.toHaveBeenCalled();
      expect(actions.insert).toHaveBeenCalledWith([
        { permissionId: PERM_ID, name: 'export' },
      ]);
    });

    it('a removed action held by an explicit grant → 409, nothing deleted or inserted', async () => {
      currentActions('read', 'export');
      grantActions.existsBy.mockResolvedValue(true);

      expect(await failure(replace(['share']))).toEqual({
        status: 409,
        code: 'conflict',
      });
      expect(actions.delete).not.toHaveBeenCalled();
      expect(actions.insert).not.toHaveBeenCalled();
      expect(writer.assertAdminRemains).not.toHaveBeenCalled();
      expect(logs[0]).toContain(`id=${PERM_ID} version=- result=409`);
    });

    it('a changed action set moves updated_at with now(), in SQL', async () => {
      currentActions('read');

      await replace(['read', 'export']);

      const [id, patch] = permissions.update.mock.calls[0] as [
        string,
        { updatedAt: () => string },
      ];
      expect(id).toBe(PERM_ID);
      expect(patch.updatedAt()).toBe('now()');
    });
  });

  describe('replace: the permission row', () => {
    it('unknown id → 404, actions never read', async () => {
      permissions.findOneBy.mockResolvedValue(null);

      expect(
        await failure(
          service.replace(ACTOR, PERM_ID, { name: 'x', actions: ['a'] }),
        ),
      ).toEqual({ status: 404, code: 'not_found' });
      expect(actions.find).not.toHaveBeenCalled();
      expect(logs[0]).toContain(`id=${PERM_ID} version=- result=404`);
    });

    it('a missing description clears the old one (full replacement)', async () => {
      permissions.findOneBy.mockResolvedValue(stored({ description: 'old' }));

      await service.replace(ACTOR, PERM_ID, {
        name: 'renamed',
        actions: ['read'],
      });

      expect(permissions.save).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'renamed', description: null }),
      );
    });

    it('renaming onto a taken name → 409 before the actions are touched', async () => {
      permissions.save.mockRejectedValue(uniqueViolation());

      expect(
        (
          await failure(
            service.replace(ACTOR, PERM_ID, { name: 'users', actions: ['a'] }),
          )
        ).status,
      ).toBe(409);
      expect(actions.find).not.toHaveBeenCalled();
    });

    it('logs result=200 with the new version', async () => {
      await service.replace(ACTOR, PERM_ID, {
        name: 'reports',
        actions: ['read'],
      });

      expect(logs).toEqual([
        `rbac.admin actorUserId=${ACTOR} op=replace entity=permission id=${PERM_ID} version=7 result=200`,
      ]);
    });
  });

  describe('delete', () => {
    it('ungranted: bump → exists → delete → assertAdmin; logs result=204', async () => {
      await expect(service.delete(ACTOR, PERM_ID)).resolves.toBeUndefined();

      expect(grants.existsBy).toHaveBeenCalledWith({ permissionId: PERM_ID });
      expect(calls).toEqual(['bump', 'exists', 'delete', 'assertAdmin']);
      expect(logs[0]).toContain(
        `op=delete entity=permission id=${PERM_ID} version=7 result=204`,
      );
    });

    it('unknown id → 404, the grant check never runs', async () => {
      permissions.existsBy.mockResolvedValue(false);

      expect((await failure(service.delete(ACTOR, PERM_ID))).status).toBe(404);
      expect(grants.existsBy).not.toHaveBeenCalled();
      expect(permissions.delete).not.toHaveBeenCalled();
    });

    it('granted to a role → 409, nothing deleted (the CASCADE never fires)', async () => {
      grants.existsBy.mockResolvedValue(true);

      expect(await failure(service.delete(ACTOR, PERM_ID))).toEqual({
        status: 409,
        code: 'conflict',
      });
      expect(permissions.delete).not.toHaveBeenCalled();
    });
  });

  it('never logs the name, the description or the actions', async () => {
    await service.create(ACTOR, {
      name: 'reports',
      description: 'secret-ish',
      actions: ['export'],
    });

    expect(logs.join('\n')).not.toMatch(/reports|secret-ish|export/);
  });
});
