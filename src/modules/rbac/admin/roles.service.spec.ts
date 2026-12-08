import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';

import { ApiException } from '@/core/http/api-exception';

import { Grant } from '../entities/grant.entity';
import { Role } from '../entities/role.entity';
import { UserRole } from '../entities/user-role.entity';
import { PolicyWriter } from '../policy-writer.service';
import { RolesService } from './roles.service';

// @Transactional() needs a real DataSource: a no-op here. Commit/rollback of data AND version is
// proven against Postgres in test/admin-roles.e2e-spec.ts.
jest.mock('typeorm-transactional', () => ({
  ...jest.requireActual<object>('typeorm-transactional'),
  Transactional: () => () => undefined,
}));

const ACTOR = 'actor-1';
const ROLE_ID = 'role-1';
const NOW = new Date('2026-12-08T10:00:00Z');
const stored = (over: Partial<Role> = {}): Role => ({
  id: ROLE_ID,
  name: 'editor',
  description: null,
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});

const uniqueViolation = () =>
  new QueryFailedError(
    'INSERT',
    [],
    Object.assign(new Error('dup'), { code: '23505' }),
  );

/** Resolves to the HTTP status + code of the ApiException the promise rejects with. */
const failure = async (p: Promise<unknown>) => {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof ApiException))
    throw new Error(`not an ApiException: ${String(error)}`);
  return { status: error.getStatus(), code: error.code };
};

describe('RolesService', () => {
  let service: RolesService;
  /** Every step in order: the ORDER is what PolicyWriter's contract is about. */
  let calls: string[];
  const roles = {
    find: jest.fn(),
    findOneBy: jest.fn(),
    existsBy: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    delete: jest.fn(),
  };
  const grants = { countBy: jest.fn() };
  const userRoles = { countBy: jest.fn() };
  const writer = { bumpVersion: jest.fn(), assertAdminRemains: jest.fn() };
  let logs: string[];

  const track =
    <T>(label: string, value: T) =>
    () => {
      calls.push(label);
      return Promise.resolve(value);
    };

  beforeEach(async () => {
    jest.resetAllMocks();
    calls = [];
    logs = [];
    writer.bumpVersion.mockImplementation(track('bump', 7));
    writer.assertAdminRemains.mockImplementation(
      track('assertAdmin', undefined),
    );
    roles.create.mockImplementation((v: Partial<Role>) => v);
    roles.save.mockImplementation((r: Role) => {
      calls.push('save');
      return Promise.resolve({ ...stored(), ...r });
    });
    roles.findOneBy.mockImplementation(track('find', stored()));
    roles.existsBy.mockImplementation(track('exists', true));
    roles.delete.mockImplementation(track('delete', { affected: 1 }));
    grants.countBy.mockResolvedValue(0);
    userRoles.countBy.mockResolvedValue(0);

    const moduleRef = await Test.createTestingModule({
      providers: [
        RolesService,
        { provide: getRepositoryToken(Role), useValue: roles },
        { provide: getRepositoryToken(Grant), useValue: grants },
        { provide: getRepositoryToken(UserRole), useValue: userRoles },
        { provide: PolicyWriter, useValue: writer },
      ],
    }).compile();
    service = moduleRef.get(RolesService);

    const capture = (m: unknown) => {
      logs.push(String(m));
    };
    jest.spyOn(Logger.prototype, 'log').mockImplementation(capture);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('list', () => {
    it('sorted by name, mapped to the 5-field DTO, no version bump', async () => {
      roles.find.mockResolvedValue([stored({ name: 'admin' })]);

      await expect(service.list()).resolves.toEqual([
        {
          id: ROLE_ID,
          name: 'admin',
          description: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ]);
      expect(roles.find).toHaveBeenCalledWith({ order: { name: 'ASC' } });
      expect(writer.bumpVersion).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('bump → save → assertAdmin, returns the role, logs result=201', async () => {
      const role = await service.create(ACTOR, { name: 'editor' });

      expect(calls).toEqual(['bump', 'save', 'assertAdmin']);
      expect(role).toEqual(stored());
      expect(roles.create).toHaveBeenCalledWith({
        name: 'editor',
        description: null,
      });
      expect(logs).toEqual([
        `rbac.admin actorUserId=${ACTOR} op=create entity=role id=${ROLE_ID} version=7 result=201`,
      ]);
    });

    it('name taken (23505) → 409 conflict, logs result=409 version=-', async () => {
      roles.save.mockRejectedValue(uniqueViolation());

      expect(await failure(service.create(ACTOR, { name: 'editor' }))).toEqual({
        status: 409,
        code: 'conflict',
      });
      expect(writer.assertAdminRemains).not.toHaveBeenCalled();
      expect(logs).toEqual([
        `rbac.admin actorUserId=${ACTOR} op=create entity=role id=- version=- result=409`,
      ]);
    });

    it('any other DB error is rethrown untouched (→ 500 by the filter)', async () => {
      const boom = new Error('boom');
      roles.save.mockRejectedValue(boom);

      await expect(service.create(ACTOR, { name: 'editor' })).rejects.toBe(
        boom,
      );
      expect(logs[0]).toContain('result=500');
    });

    it('never logs the name or the description', async () => {
      await service.create(ACTOR, {
        name: 'editor',
        description: 'secret-ish',
      });

      expect(logs.join('\n')).not.toMatch(/editor|secret-ish/);
    });
  });

  describe('replace', () => {
    it('bump → find → save → assertAdmin; a missing description clears the old one', async () => {
      roles.findOneBy.mockImplementation(
        track('find', stored({ description: 'old' })),
      );

      const role = await service.replace(ACTOR, ROLE_ID, { name: 'writer' });

      expect(calls).toEqual(['bump', 'find', 'save', 'assertAdmin']);
      expect(role).toMatchObject({
        id: ROLE_ID,
        name: 'writer',
        description: null,
      });
      expect(logs[0]).toContain(
        `op=replace entity=role id=${ROLE_ID} version=7 result=200`,
      );
    });

    it('unknown id → 404 not_found, nothing saved', async () => {
      roles.findOneBy.mockResolvedValue(null);

      expect(
        await failure(service.replace(ACTOR, ROLE_ID, { name: 'x' })),
      ).toEqual({
        status: 404,
        code: 'not_found',
      });
      expect(roles.save).not.toHaveBeenCalled();
      expect(logs[0]).toContain(`id=${ROLE_ID} version=- result=404`);
    });

    it('renaming to a taken name → 409', async () => {
      roles.save.mockRejectedValue(uniqueViolation());

      expect(
        (await failure(service.replace(ACTOR, ROLE_ID, { name: 'admin' })))
          .status,
      ).toBe(409);
    });
  });

  describe('delete', () => {
    it('unused role: bump → exists → delete → assertAdmin, logs result=204', async () => {
      await expect(service.delete(ACTOR, ROLE_ID)).resolves.toBeUndefined();

      expect(calls).toEqual(['bump', 'exists', 'delete', 'assertAdmin']);
      expect(logs[0]).toContain(
        `op=delete entity=role id=${ROLE_ID} version=7 result=204`,
      );
    });

    it('unknown id → 404, the in-use check never runs', async () => {
      roles.existsBy.mockResolvedValue(false);

      expect((await failure(service.delete(ACTOR, ROLE_ID))).status).toBe(404);
      expect(grants.countBy).not.toHaveBeenCalled();
      expect(roles.delete).not.toHaveBeenCalled();
    });

    it.each([
      ['has grants', 1, 0],
      ['is assigned to users', 0, 2],
      ['has both', 3, 1],
    ])('role %s → 409 conflict, nothing deleted', async (_label, g, u) => {
      grants.countBy.mockResolvedValue(g);
      userRoles.countBy.mockResolvedValue(u);

      expect(await failure(service.delete(ACTOR, ROLE_ID))).toEqual({
        status: 409,
        code: 'conflict',
      });
      expect(grants.countBy).toHaveBeenCalledWith({ roleId: ROLE_ID });
      expect(userRoles.countBy).toHaveBeenCalledWith({ roleId: ROLE_ID });
      expect(roles.delete).not.toHaveBeenCalled();
      expect(logs[0]).toContain('result=409');
    });
  });
});
