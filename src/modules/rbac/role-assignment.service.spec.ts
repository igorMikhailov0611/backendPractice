import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';

import { Role } from './entities/role.entity';
import { PolicyWriter } from './policy-writer.service';
import { RoleAssignment } from './role-assignment.service';

// @Transactional() needs a real DataSource: a no-op here. The "same transaction" and the
// MANDATORY check are proven against Postgres in test/default-role.e2e-spec.ts.
jest.mock('typeorm-transactional', () => ({
  ...jest.requireActual<object>('typeorm-transactional'),
  Transactional: () => () => undefined,
}));

describe('RoleAssignment', () => {
  let service: RoleAssignment;
  /** Every DB call in order, as a short label: the order IS the behaviour under test. */
  let calls: string[];
  const manager = { query: jest.fn(), findOne: jest.fn() };
  const writer = { lock: jest.fn(), bumpVersion: jest.fn() };

  const label = (sql: string): string =>
    sql.startsWith('INSERT INTO user_roles') ? 'insert' : sql;

  beforeEach(async () => {
    jest.resetAllMocks();
    calls = [];
    manager.query.mockImplementation((sql: string) => {
      calls.push(label(sql));
      return Promise.resolve([]);
    });
    manager.findOne.mockImplementation(() => {
      calls.push('findRole');
      return Promise.resolve({ id: 'role-user' });
    });
    writer.lock.mockImplementation(() => {
      calls.push('lock');
      return Promise.resolve();
    });
    writer.bumpVersion.mockImplementation(() => {
      calls.push('bump');
      return Promise.resolve(2);
    });

    const moduleRef = await Test.createTestingModule({
      providers: [
        RoleAssignment,
        { provide: getDataSourceToken(), useValue: { manager } },
        { provide: PolicyWriter, useValue: writer },
      ],
    }).compile();
    service = moduleRef.get(RoleAssignment);
  });

  describe('role `user` exists (bootstrap done)', () => {
    it('lock → find role → insert → bump, and returns true', async () => {
      await expect(service.assignDefaultRole('u1')).resolves.toBe(true);

      expect(calls).toEqual(['lock', 'findRole', 'insert', 'bump']);
    });

    it('inserts exactly (userId, roleId), idempotently', async () => {
      await service.assignDefaultRole('u1');

      expect(manager.findOne).toHaveBeenCalledWith(Role, {
        where: { name: 'user' },
        select: { id: true },
      });
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('ON CONFLICT DO NOTHING'),
        ['u1', 'role-user'],
      );
    });

    it('logs rbac.default_role_assigned with the user id', async () => {
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();

      await service.assignDefaultRole('u1');

      expect(log).toHaveBeenCalledWith('rbac.default_role_assigned userId=u1');
    });
  });

  describe('role `user` missing (bootstrap skipped so far)', () => {
    beforeEach(() => {
      manager.findOne.mockImplementation(() => {
        calls.push('findRole');
        return Promise.resolve(null);
      });
    });

    it('takes the lock, writes nothing, does not bump, returns false', async () => {
      await expect(service.assignDefaultRole('u1')).resolves.toBe(false);

      // The lock still comes first: it is what orders us against a concurrent bootstrap.
      expect(calls).toEqual(['lock', 'findRole']);
    });

    it('warns rbac.default_role_skipped reason=not_bootstrapped', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await service.assignDefaultRole('u1');

      expect(warn).toHaveBeenCalledWith(
        'rbac.default_role_skipped reason=not_bootstrapped userId=u1',
      );
    });
  });

  it('a DB error propagates, so the caller rolls the whole activation back', async () => {
    const dbDown = new Error('connection terminated');
    writer.lock.mockRejectedValue(dbDown);

    await expect(service.assignDefaultRole('u1')).rejects.toBe(dbDown);
  });
});
