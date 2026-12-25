import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ApiException } from '@/core/http/api-exception';
import { User, UserStatus } from '@/modules/users/entities/user.entity';

import { Role } from '../entities/role.entity';
import { UserRole } from '../entities/user-role.entity';
import { PolicyWriter } from '../policy-writer.service';
import { UserRolesService } from './user-roles.service';

// @Transactional() needs a real DataSource: a no-op here. Rollback of data AND version is
// proven against Postgres in test/admin-user-roles.e2e-spec.ts.
jest.mock('typeorm-transactional', () => ({
  ...jest.requireActual<object>('typeorm-transactional'),
  Transactional: () => () => undefined,
}));

const ACTOR = 'actor-1';
const USER_ID = 'user-1';
const R1 = 'role-1';
const R2 = 'role-2';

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

describe('UserRolesService', () => {
  let service: UserRolesService;
  /** Every step in order: the ORDER is PolicyWriter's contract. */
  let calls: string[];
  let logs: string[];

  const userRoles = { find: jest.fn(), delete: jest.fn(), insert: jest.fn() };
  // Every role-lookup method the implementation might reasonably use.
  const roles = {
    find: jest.fn(),
    findBy: jest.fn(),
    count: jest.fn(),
    countBy: jest.fn(),
    existsBy: jest.fn(),
  };
  const users = { existsBy: jest.fn(), findOne: jest.fn() };
  const writer = { bumpVersion: jest.fn(), assertAdminRemains: jest.fn() };

  const track =
    <T>(label: string, value: T) =>
    () => {
      calls.push(label);
      return Promise.resolve(value);
    };

  /** Makes every role lookup answer as if exactly `existing` ids are in the table. */
  const existingRoles = (...existing: string[]) => {
    const rows = existing.map((id) => ({ id }));
    roles.find.mockImplementation(track('roles', rows));
    roles.findBy.mockImplementation(track('roles', rows));
    roles.count.mockImplementation(track('roles', rows.length));
    roles.countBy.mockImplementation(track('roles', rows.length));
    roles.existsBy.mockImplementation(({ id }: { id: string }) => {
      calls.push('roles');
      return Promise.resolve(existing.includes(id));
    });
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    calls = [];
    logs = [];

    writer.bumpVersion.mockImplementation(track('bump', 7));
    writer.assertAdminRemains.mockImplementation(
      track('assertAdmin', undefined),
    );
    users.existsBy.mockImplementation(track('userExists', true));
    users.findOne.mockImplementation(
      track('userExists', { id: USER_ID, status: UserStatus.Active }),
    );
    existingRoles(R1, R2);
    userRoles.delete.mockImplementation(track('deleteLinks', undefined));
    userRoles.insert.mockImplementation(track('insertLinks', undefined));
    userRoles.find.mockImplementation(
      track('readRoleIds', [{ roleId: R1 }, { roleId: R2 }]),
    );

    const moduleRef = await Test.createTestingModule({
      providers: [
        UserRolesService,
        { provide: getRepositoryToken(UserRole), useValue: userRoles },
        { provide: getRepositoryToken(Role), useValue: roles },
        { provide: getRepositoryToken(User), useValue: users },
        { provide: PolicyWriter, useValue: writer },
      ],
    }).compile();
    service = moduleRef.get(UserRolesService);

    jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((m: string) => void logs.push(m));
    jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation((m: string) => void logs.push(m));
  });

  describe('get', () => {
    it('returns { userId, roleIds } sorted by the query', async () => {
      await expect(service.get(USER_ID)).resolves.toEqual({
        userId: USER_ID,
        roleIds: [R1, R2],
      });
      expect(userRoles.find).toHaveBeenCalledWith(
        expect.objectContaining({ order: { roleId: 'ASC' } }),
      );
      expect(writer.bumpVersion).not.toHaveBeenCalled();
    });

    it('unknown user → 404 not_found, no role read', async () => {
      users.existsBy.mockResolvedValue(false);
      await expect(failure(service.get(USER_ID))).resolves.toEqual({
        status: 404,
        code: 'not_found',
      });
      expect(userRoles.find).not.toHaveBeenCalled();
    });
  });

  describe('replace', () => {
    it('bump → user → roles → delete → insert → assertAdmin → read, and audits once', async () => {
      await expect(
        service.replace(ACTOR, USER_ID, { roleIds: [R1, R2] }),
      ).resolves.toEqual({ userId: USER_ID, roleIds: [R1, R2] });

      expect(calls).toEqual([
        'bump',
        'userExists',
        // one lookup or one per id, both are fine
        ...calls.filter((c) => c === 'roles'),
        'deleteLinks',
        'insertLinks',
        'assertAdmin',
        'readRoleIds',
      ]);
      expect(calls).toContain('roles');
      expect(userRoles.delete).toHaveBeenCalledWith({ userId: USER_ID });
      expect(userRoles.insert).toHaveBeenCalledWith([
        { userId: USER_ID, roleId: R1 },
        { userId: USER_ID, roleId: R2 },
      ]);
      expect(logs).toEqual([
        `rbac.admin actorUserId=${ACTOR} op=replace entity=user_roles id=${USER_ID} version=7 result=200`,
      ]);
    });

    it('roleIds: [] → deletes every link, inserts nothing, still checks the invariant', async () => {
      userRoles.find.mockResolvedValue([]);

      await expect(
        service.replace(ACTOR, USER_ID, { roleIds: [] }),
      ).resolves.toEqual({ userId: USER_ID, roleIds: [] });

      expect(userRoles.delete).toHaveBeenCalledWith({ userId: USER_ID });
      expect(userRoles.insert).not.toHaveBeenCalled();
      expect(writer.assertAdminRemains).toHaveBeenCalled();
    });

    it('unknown user → 404, nothing written, audited with version=-', async () => {
      users.findOne.mockResolvedValue(null);

      await expect(
        failure(service.replace(ACTOR, USER_ID, { roleIds: [R1] })),
      ).resolves.toEqual({ status: 404, code: 'not_found' });

      expect(userRoles.delete).not.toHaveBeenCalled();
      expect(logs).toEqual([
        `rbac.admin actorUserId=${ACTOR} op=replace entity=user_roles id=${USER_ID} version=- result=404`,
      ]);
    });

    it.each([UserStatus.Deleting, UserStatus.Deleted])(
      'a %s user → 409 conflict, nothing written (deletion doc "Dependencies")',
      async (status) => {
        users.findOne.mockResolvedValue({ id: USER_ID, status });

        await expect(
          failure(service.replace(ACTOR, USER_ID, { roleIds: [R1] })),
        ).resolves.toEqual({ status: 409, code: 'conflict' });

        // Checked after bumpVersion() took the policy lock, the one deletion acceptance takes too.
        expect(writer.bumpVersion).toHaveBeenCalled();
        expect(userRoles.delete).not.toHaveBeenCalled();
        expect(userRoles.insert).not.toHaveBeenCalled();
      },
    );

    it.each([UserStatus.Pending, UserStatus.Blocked])(
      'a %s user may still get roles',
      async (status) => {
        users.findOne.mockResolvedValue({ id: USER_ID, status });
        await expect(
          service.replace(ACTOR, USER_ID, { roleIds: [R1] }),
        ).resolves.toBeDefined();
      },
    );

    it('one unknown role among known ones → 404 not_found, nothing written', async () => {
      existingRoles(R1);

      await expect(
        failure(service.replace(ACTOR, USER_ID, { roleIds: [R1, 'role-x'] })),
      ).resolves.toEqual({ status: 404, code: 'not_found' });

      expect(userRoles.delete).not.toHaveBeenCalled();
      expect(userRoles.insert).not.toHaveBeenCalled();
    });

    it('roleIds: [] needs no role lookup to succeed', async () => {
      existingRoles();
      userRoles.find.mockResolvedValue([]);

      await expect(
        service.replace(ACTOR, USER_ID, { roleIds: [] }),
      ).resolves.toEqual({ userId: USER_ID, roleIds: [] });
    });

    it('admin invariant fails → 409 propagates, audited as rejected', async () => {
      const conflict = new ApiException(409, 'conflict', 'last admin');
      writer.assertAdminRemains.mockRejectedValue(conflict);

      await expect(
        failure(service.replace(ACTOR, USER_ID, { roleIds: [] })),
      ).resolves.toEqual({ status: 409, code: 'conflict' });
      expect(logs).toEqual([
        `rbac.admin actorUserId=${ACTOR} op=replace entity=user_roles id=${USER_ID} version=- result=409`,
      ]);
    });
  });
});
