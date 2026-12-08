import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';

import { ApiException } from '@/core/http/api-exception';

import { PolicyWriter } from './policy-writer.service';

// @Transactional() needs a real DataSource: a no-op here. The SQL itself (which users count as
// holding rbac@manage), the row lock and the rollback are proven in test/policy-writer.e2e-spec.ts.
jest.mock('typeorm-transactional', () => ({
  ...jest.requireActual<object>('typeorm-transactional'),
  Transactional: () => () => undefined,
}));

describe('PolicyWriter', () => {
  let writer: PolicyWriter;
  const manager = { query: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        PolicyWriter,
        { provide: getDataSourceToken(), useValue: { manager } },
      ],
    }).compile();
    writer = moduleRef.get(PolicyWriter);
  });

  describe('lock', () => {
    it('SELECT … FOR UPDATE on the singleton, no version change', async () => {
      manager.query.mockResolvedValue([{ id: 1 }]);

      await writer.lock();

      expect(manager.query).toHaveBeenCalledTimes(1);
      const [sql] = manager.query.mock.calls[0] as [string];
      expect(sql).toMatch(/FOR UPDATE/);
      expect(sql).not.toMatch(/UPDATE rbac_policy_state/);
    });
  });

  describe('bumpVersion', () => {
    it('increments and returns the new version as a number (bigint arrives as a string)', async () => {
      // TypeORM's Postgres driver: `[rows, affectedRowCount]` for UPDATE.
      manager.query.mockResolvedValue([[{ version: '42' }], 1]);

      await expect(writer.bumpVersion()).resolves.toBe(42);
      const [sql] = manager.query.mock.calls[0] as [string];
      expect(sql).toMatch(/SET version = version \+ 1/);
      expect(sql).toMatch(/RETURNING version/);
    });

    it('throws when the singleton row is missing (never silently "bumps" nothing)', async () => {
      manager.query.mockResolvedValue([[], 0]);

      await expect(writer.bumpVersion()).rejects.toThrow(/missing/);
    });
  });

  describe('assertAdminRemains', () => {
    it('resolves when at least one active user still holds rbac@manage', async () => {
      manager.query.mockResolvedValue([{ ok: true }]);

      await expect(writer.assertAdminRemains()).resolves.toBeUndefined();
      expect(manager.query).toHaveBeenCalledWith(expect.any(String), [
        'active',
        'rbac',
        'manage',
      ]);
    });

    it('409 conflict when nobody would hold rbac@manage', async () => {
      manager.query.mockResolvedValue([{ ok: false }]);

      const error = await writer.assertAdminRemains().then(
        () => {
          throw new Error('expected a 409');
        },
        (e: ApiException) => e,
      );

      expect(error).toBeInstanceOf(ApiException);
      expect(error.getStatus()).toBe(409);
      expect(error.code).toBe('conflict');
    });

    it('a DB error propagates unchanged (it is not turned into a 409)', async () => {
      const dbDown = new Error('connection terminated');
      manager.query.mockRejectedValue(dbDown);

      await expect(writer.assertAdminRemains()).rejects.toBe(dbDown);
    });
  });
});
