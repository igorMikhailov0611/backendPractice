import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { In, QueryFailedError } from 'typeorm';

import { ApiException } from '@/core/http/api-exception';

import { GrantAction } from '../entities/grant-action.entity';
import { Grant } from '../entities/grant.entity';
import { PermissionAction } from '../entities/permission-action.entity';
import { Permission } from '../entities/permission.entity';
import { Role } from '../entities/role.entity';
import { PolicyWriter } from '../policy-writer.service';
import { GrantsService } from './grants.service';

// @Transactional() needs a real DataSource: a no-op here. Rollback of data AND version is
// proven against Postgres in test/admin-grants.e2e-spec.ts.
jest.mock('typeorm-transactional', () => ({
  ...jest.requireActual<object>('typeorm-transactional'),
  Transactional: () => () => undefined,
}));

const ACTOR = 'actor-1';
const GRANT_ID = 'grant-1';
const ROLE_ID = 'role-1';
const PERM_ID = 'perm-1';
const NOW = new Date('2026-12-08T10:00:00Z');

const storedGrant = (over: Partial<Grant> = {}): Grant => ({
  id: GRANT_ID,
  roleId: ROLE_ID,
  permissionId: PERM_ID,
  allActions: false,
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});
/** What GRANT_SELECT returns. */
const row = (allActions: boolean, actions: string[]) => ({
  id: GRANT_ID,
  roleId: ROLE_ID,
  permissionId: PERM_ID,
  allActions,
  actions,
  createdAt: NOW,
  updatedAt: NOW,
});
const BODY = { roleId: ROLE_ID, permissionId: PERM_ID };

const uniqueViolation = () =>
  new QueryFailedError(
    'INSERT',
    [],
    Object.assign(new Error('dup'), { code: '23505' }),
  );

/** The status + code (+ message) of the ApiException the promise rejects with. */
const failure = async (p: Promise<unknown>) => {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof ApiException)) {
    throw new Error(`not an ApiException: ${String(error)}`);
  }
  return {
    status: error.getStatus(),
    code: error.code,
    message: error.message,
  };
};

describe('GrantsService', () => {
  let service: GrantsService;
  /** Every step in order: the ORDER is PolicyWriter's contract. */
  let calls: string[];
  let logs: string[];

  const grants = {
    query: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    findOneBy: jest.fn(),
    existsBy: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  };
  const grantActions = { insert: jest.fn(), delete: jest.fn() };
  const roles = { existsBy: jest.fn() };
  const permissions = { existsBy: jest.fn() };
  const actions = { find: jest.fn() };
  const writer = { bumpVersion: jest.fn(), assertAdminRemains: jest.fn() };

  const track =
    <T>(label: string, value: T) =>
    () => {
      calls.push(label);
      return Promise.resolve(value);
    };

  /** The permission's action rows that match the query (`id-<name>`). */
  const existingActions = (...names: string[]) =>
    actions.find.mockImplementation(
      track(
        'resolveActions',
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
    roles.existsBy.mockImplementation(track('roleExists', true));
    permissions.existsBy.mockImplementation(track('permissionExists', true));
    existingActions();
    grants.create.mockImplementation((v: Partial<Grant>) => v);
    grants.save.mockImplementation((g: Partial<Grant>) => {
      calls.push('save');
      return Promise.resolve({ ...storedGrant(), ...g });
    });
    grants.findOneBy.mockImplementation(track('findGrant', storedGrant()));
    grants.existsBy.mockImplementation(track('grantExists', true));
    grants.update.mockImplementation(track('touch', undefined));
    grants.delete.mockImplementation(track('delete', undefined));
    grants.query.mockImplementation(track('read', [row(true, [])]));
    grantActions.insert.mockImplementation(track('insertLinks', undefined));
    grantActions.delete.mockImplementation(track('deleteLinks', undefined));

    const moduleRef = await Test.createTestingModule({
      providers: [
        GrantsService,
        { provide: getRepositoryToken(Grant), useValue: grants },
        { provide: getRepositoryToken(GrantAction), useValue: grantActions },
        { provide: getRepositoryToken(Role), useValue: roles },
        { provide: getRepositoryToken(Permission), useValue: permissions },
        { provide: getRepositoryToken(PermissionAction), useValue: actions },
        { provide: PolicyWriter, useValue: writer },
      ],
    }).compile();
    service = moduleRef.get(GrantsService);

    const capture = (m: unknown) => {
      logs.push(String(m));
    };
    jest.spyOn(Logger.prototype, 'log').mockImplementation(capture);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('list', () => {
    it('one grouped query in a stable order, no version bump', async () => {
      grants.query.mockResolvedValue([row(true, [])]);

      await expect(service.list()).resolves.toEqual([row(true, [])]);
      const [sql] = grants.query.mock.calls[0] as [string];
      expect(sql).toMatch(/ORDER BY g\.created_at, g\.id$/);
      expect(writer.bumpVersion).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it.each([
      ['omitted', undefined],
      ['empty', []],
    ])(
      'actions %s → all_actions=true, no action lookup, no links',
      async (_label, list) => {
        const result = await service.create(ACTOR, { ...BODY, actions: list });

        expect(grants.create).toHaveBeenCalledWith({
          ...BODY,
          allActions: true,
        });
        expect(calls).toEqual([
          'bump',
          'roleExists',
          'permissionExists',
          'save',
          'assertAdmin',
          'read',
        ]);
        expect(result).toEqual(row(true, []));
        expect(logs).toEqual([
          `rbac.admin actorUserId=${ACTOR} op=create entity=grant id=${GRANT_ID} version=7 result=201`,
        ]);
      },
    );

    it('explicit actions → resolved to ids of THIS permission, all_actions=false, links inserted', async () => {
      existingActions('read', 'list');

      await service.create(ACTOR, { ...BODY, actions: ['read', 'list'] });

      expect(actions.find).toHaveBeenCalledWith({
        where: { permissionId: PERM_ID, name: In(['read', 'list']) },
        select: { id: true, name: true },
      });
      expect(grants.create).toHaveBeenCalledWith({
        ...BODY,
        allActions: false,
      });
      expect(grantActions.insert).toHaveBeenCalledWith([
        { grantId: GRANT_ID, permissionActionId: 'id-read' },
        { grantId: GRANT_ID, permissionActionId: 'id-list' },
      ]);
      expect(calls).toEqual([
        'bump',
        'roleExists',
        'permissionExists',
        'resolveActions',
        'save',
        'insertLinks',
        'assertAdmin',
        'read',
      ]);
    });

    it('an action the permission does not have → 400 naming it, nothing saved', async () => {
      existingActions('manage');

      expect(
        await failure(
          service.create(ACTOR, { ...BODY, actions: ['manage', 'read'] }),
        ),
      ).toEqual({
        status: 400,
        code: 'bad_request',
        message: expect.stringContaining('read') as unknown as string,
      });
      expect(grants.save).not.toHaveBeenCalled();
      expect(logs[0]).toContain('id=- version=- result=400');
    });

    it('unknown role → 404 before the permission is even looked up', async () => {
      roles.existsBy.mockResolvedValue(false);

      expect(await failure(service.create(ACTOR, BODY))).toMatchObject({
        status: 404,
        message: 'Role not found',
      });
      expect(permissions.existsBy).not.toHaveBeenCalled();
    });

    it('unknown permission → 404, actions never resolved', async () => {
      permissions.existsBy.mockResolvedValue(false);

      expect(
        await failure(service.create(ACTOR, { ...BODY, actions: ['read'] })),
      ).toMatchObject({ status: 404, message: 'Permission not found' });
      expect(actions.find).not.toHaveBeenCalled();
    });

    it('the pair already has a grant (23505) → 409, no links inserted', async () => {
      grants.save.mockRejectedValue(uniqueViolation());

      expect(await failure(service.create(ACTOR, BODY))).toMatchObject({
        status: 409,
        code: 'conflict',
      });
      expect(grantActions.insert).not.toHaveBeenCalled();
    });

    it('other DB errors are rethrown untouched (→ 500)', async () => {
      const boom = new Error('boom');
      grants.save.mockRejectedValue(boom);

      await expect(service.create(ACTOR, BODY)).rejects.toBe(boom);
      expect(logs[0]).toContain('result=500');
    });
  });

  describe('replace', () => {
    it('explicit → all: links replaced wholesale, updated_at touched', async () => {
      await service.replace(ACTOR, GRANT_ID, BODY);

      expect(grants.save).toHaveBeenCalledWith(
        expect.objectContaining({ allActions: true }),
      );
      expect(grantActions.delete).toHaveBeenCalledWith({ grantId: GRANT_ID });
      expect(grantActions.insert).not.toHaveBeenCalled();
      expect(calls).toEqual([
        'bump',
        'findGrant',
        'roleExists',
        'permissionExists',
        'save',
        'deleteLinks',
        'touch',
        'assertAdmin',
        'read',
      ]);
      expect(logs[0]).toContain(
        `op=replace entity=grant id=${GRANT_ID} version=7 result=200`,
      );
    });

    it('moving to another role and permission + explicit actions', async () => {
      existingActions('export');

      await service.replace(ACTOR, GRANT_ID, {
        roleId: 'role-2',
        permissionId: 'perm-2',
        actions: ['export'],
      });

      expect(grants.save).toHaveBeenCalledWith(
        expect.objectContaining({
          roleId: 'role-2',
          permissionId: 'perm-2',
          allActions: false,
        }),
      );
      expect(actions.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { permissionId: 'perm-2', name: In(['export']) },
        }),
      );
      expect(grantActions.insert).toHaveBeenCalledWith([
        { grantId: GRANT_ID, permissionActionId: 'id-export' },
      ]);
    });

    it('unknown grant → 404 before role/permission checks', async () => {
      grants.findOneBy.mockResolvedValue(null);

      expect(
        await failure(service.replace(ACTOR, GRANT_ID, BODY)),
      ).toMatchObject({ status: 404, message: 'Grant not found' });
      expect(roles.existsBy).not.toHaveBeenCalled();
      expect(logs[0]).toContain(`id=${GRANT_ID} version=- result=404`);
    });

    it('the admin invariant fails → its 409 propagates', async () => {
      writer.assertAdminRemains.mockRejectedValue(
        new ApiException(409, 'conflict', 'last admin'),
      );

      expect(
        (await failure(service.replace(ACTOR, GRANT_ID, BODY))).status,
      ).toBe(409);
    });
  });

  describe('delete', () => {
    it('bump → exists → delete → assertAdmin; logs result=204', async () => {
      await expect(service.delete(ACTOR, GRANT_ID)).resolves.toBeUndefined();

      expect(calls).toEqual(['bump', 'grantExists', 'delete', 'assertAdmin']);
      expect(logs[0]).toContain(
        `op=delete entity=grant id=${GRANT_ID} version=7 result=204`,
      );
    });

    it('unknown grant → 404, nothing deleted', async () => {
      grants.existsBy.mockResolvedValue(false);

      expect((await failure(service.delete(ACTOR, GRANT_ID))).status).toBe(404);
      expect(grants.delete).not.toHaveBeenCalled();
    });

    it("the last admin's rbac grant → assertAdminRemains' 409 propagates", async () => {
      writer.assertAdminRemains.mockRejectedValue(
        new ApiException(409, 'conflict', 'last admin'),
      );

      expect((await failure(service.delete(ACTOR, GRANT_ID))).status).toBe(409);
      expect(logs[0]).toContain('result=409');
    });
  });
});
