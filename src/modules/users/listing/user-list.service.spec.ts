import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';

import { User } from '../entities/user.entity';
import { invalidCursor, UserListCursor } from './user-list-cursor';
import { UserListService } from './user-list.service';
import type { UserListRow } from './user-list.sql';
import type { NormalizedListQuery } from './user-list.types';

// @Transactional() needs typeorm-transactional's context; here it just runs the method.
jest.mock('typeorm-transactional', () => ({
  Transactional: () => () => undefined,
}));

const ACTOR = '11111111-1111-4111-8111-111111111111';
const SNAPSHOT = '2026-12-25T12:00:00.000000Z';
const QUERY: NormalizedListQuery = {
  limit: 2,
  searchBy: 'email',
  q: 'secret-prefix',
  status: undefined,
  sort: 'createdAt',
  order: 'desc',
};

const row = (n: number): UserListRow => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  email: `user${n}@example.com`,
  display_name: null,
  photo_key: null,
  status: 'active',
  created_at: new Date('2026-12-25T10:00:00.000Z'),
  updated_at: new Date('2026-12-25T10:00:00.000Z'),
  cursor_created_at: '2026-12-25T10:00:00.000001Z',
});

/** pg's statement_timeout error, as TypeORM wraps it. */
const timeoutError = () =>
  new QueryFailedError(
    'SELECT …',
    [],
    Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    }),
  );

describe('UserListService', () => {
  let service: UserListService;
  let query: jest.Mock;
  let cursor: { startWalk: jest.Mock; sign: jest.Mock; verify: jest.Mock };
  let logs: string[];
  let warns: string[];

  /** The page rows the mocked DB returns after `SET LOCAL` and the snapshot read. */
  const dbReturns = (rows: UserListRow[]) => {
    query.mockImplementation((sql: string) => {
      if (sql.startsWith('SET LOCAL')) return Promise.resolve([]);
      if (sql.includes('AS "snapshotAt"')) {
        return Promise.resolve([{ snapshotAt: SNAPSHOT }]);
      }
      return Promise.resolve(rows);
    });
  };

  beforeEach(async () => {
    query = jest.fn();
    cursor = {
      startWalk: jest.fn((snapshotAt: string) => ({
        snapshotAt,
        issuedAt: 'i',
        expiresAt: 'e',
      })),
      sign: jest.fn(() => 'next.cursor'),
      verify: jest.fn(),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        UserListService,
        { provide: getRepositoryToken(User), useValue: { query } },
        { provide: UserListCursor, useValue: cursor },
        {
          provide: ConfigService,
          useValue: { get: () => 'https://api.test' },
        },
      ],
    }).compile();
    service = moduleRef.get(UserListService);

    logs = [];
    warns = [];
    jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((m: string) => void logs.push(m));
    jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation((m: string) => void warns.push(m));
  });
  afterEach(() => jest.restoreAllMocks());

  describe('the page', () => {
    it('sets the 2 s LOCAL timeout before any other query', async () => {
      dbReturns([]);
      await service.list(ACTOR, QUERY);

      expect(query.mock.calls[0]).toEqual([
        "SET LOCAL statement_timeout = '2s'",
      ]);
    });

    it('limit + 1 rows → returns `limit` items and signs from the LAST returned one', async () => {
      dbReturns([row(1), row(2), row(3)]);

      const page = await service.list(ACTOR, QUERY);

      expect(page.items.map((i) => i.id)).toEqual([row(1).id, row(2).id]);
      expect(page.nextCursor).toBe('next.cursor');
      expect(cursor.sign).toHaveBeenCalledWith(
        QUERY,
        expect.objectContaining({ snapshotAt: SNAPSHOT }),
        { lastSortValue: row(2).cursor_created_at, lastTieBreaker: row(2).id },
      );
    });

    it('exactly `limit` rows → nextCursor null, nothing signed', async () => {
      dbReturns([row(1), row(2)]);

      expect((await service.list(ACTOR, QUERY)).nextCursor).toBeNull();
      expect(cursor.sign).not.toHaveBeenCalled();
    });

    it('a next page reuses the walk from the cursor and never reads the snapshot again', async () => {
      const walk = { snapshotAt: SNAPSHOT, issuedAt: 'i0', expiresAt: 'e0' };
      cursor.verify.mockReturnValue({
        walk,
        position: { lastSortValue: 'a', lastTieBreaker: 'b' },
      });
      dbReturns([]);

      await service.list(ACTOR, QUERY, 'raw');

      expect(cursor.startWalk).not.toHaveBeenCalled();
      expect(
        query.mock.calls.some(([sql]) => String(sql).includes('snapshotAt')),
      ).toBe(false);
    });
  });

  describe('audit (doc 1.5)', () => {
    it('logs names and whitelisted values only: never q, emails or the cursor', async () => {
      dbReturns([row(1), row(2), row(3)]);

      await service.list(ACTOR, QUERY);

      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(
        new RegExp(
          `^users\\.list actorUserId=${ACTOR} searchBy=email status=none sort=createdAt ` +
            'order=desc limit=2 count=2 hasNext=true durationMs=\\d+$',
        ),
      );
      expect(logs[0]).not.toContain('secret-prefix');
      expect(logs[0]).not.toContain('example.com');
      expect(logs[0]).not.toContain('next.cursor');
    });

    it('no search, a status filter → searchBy=none status=present', async () => {
      dbReturns([]);

      await service.list(ACTOR, {
        limit: 20,
        status: 'blocked' as NormalizedListQuery['status'],
        sort: 'id',
        order: 'asc',
      });

      expect(logs[0]).toContain(
        'searchBy=none status=present sort=id order=asc limit=20 count=0 hasNext=false',
      );
    });
  });

  describe('invalid cursor', () => {
    it('logs a safe category line, rethrows, and never touches the database', async () => {
      cursor.verify.mockImplementation(() => {
        throw invalidCursor();
      });

      await expect(
        service.list(ACTOR, QUERY, 'payload.signature'),
      ).rejects.toMatchObject({ code: 'invalid_cursor' });

      expect(warns).toEqual([`users.list_invalid_cursor actorUserId=${ACTOR}`]);
      expect(query).not.toHaveBeenCalled();
      expect(logs).toEqual([]);
    });
  });

  describe('timeout (57014)', () => {
    it('→ 503 service_unavailable, a users.list_timeout line, no success line', async () => {
      query.mockImplementation((sql: string) =>
        sql.startsWith('SET LOCAL')
          ? Promise.resolve([])
          : Promise.reject(timeoutError()),
      );

      const error = await service.list(ACTOR, QUERY).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ApiException);
      expect((error as ApiException).getStatus()).toBe(503);
      expect((error as ApiException).code).toBe('service_unavailable');
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatch(
        new RegExp(
          `^users\\.list_timeout actorUserId=${ACTOR} durationMs=\\d+$`,
        ),
      );
      expect(logs).toEqual([]);
    });

    it('any other DB error is rethrown unchanged (the global filter decides 500 / 503)', async () => {
      const other = new QueryFailedError(
        'SELECT …',
        [],
        Object.assign(new Error('boom'), { code: '42P01' }),
      );
      query.mockRejectedValue(other);

      await expect(service.list(ACTOR, QUERY)).rejects.toBe(other);
      expect(warns).toEqual([]);
    });
  });
});
