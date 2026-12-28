import { UserStatus } from '../entities/user.entity';
import {
  buildUserListQuery,
  escapeLikePrefix,
  positionOf,
  type UserListRow,
} from './user-list.sql';
import type { NormalizedListQuery } from './user-list.types';

const SNAPSHOT = '2026-12-25T12:00:00.123456Z';
const ID = '0b7e7a3c-1f2d-4c5b-9a8e-6d5c4b3a2f10';
const TS = '2026-12-25T10:00:00.000001Z';
const BASE: NormalizedListQuery = {
  limit: 20,
  sort: 'createdAt',
  order: 'desc',
};

/** Collapses whitespace so assertions don't depend on the SQL's line breaks. */
const flat = (sql: string) => sql.replace(/\s+/g, ' ');

describe('escapeLikePrefix', () => {
  it.each([
    ['adm', 'adm%'],
    ['a%b', 'a\\%b%'],
    ['a_b', 'a\\_b%'],
    ['a\\b', 'a\\\\b%'],
    ['%_\\', '\\%\\_\\\\%'],
  ])('%p → %p', (q, pattern) => {
    expect(escapeLikePrefix(q)).toBe(pattern);
  });
});

describe('buildUserListQuery', () => {
  it('first page: snapshot bound, default order, limit + 1, only the 7 profile sources', () => {
    const { sql, params } = buildUserListQuery(BASE, SNAPSHOT);

    expect(flat(sql)).toContain(
      'SELECT id, email, display_name, photo_key, status, created_at, updated_at,',
    );
    expect(sql).not.toContain('password_hash');
    expect(flat(sql)).toContain('WHERE created_at < $1::timestamptz');
    expect(flat(sql)).toContain('ORDER BY created_at DESC, id DESC LIMIT $2');
    expect(params).toEqual([SNAPSHOT, 21]);
  });

  it.each([
    [
      'createdAt',
      'asc',
      'created_at ASC, id ASC',
      '(created_at, id) > ($2::timestamptz, $3::uuid)',
    ],
    [
      'createdAt',
      'desc',
      'created_at DESC, id DESC',
      '(created_at, id) < ($2::timestamptz, $3::uuid)',
    ],
    [
      'id',
      'asc',
      'id ASC, created_at ASC',
      '(id, created_at) > ($2::uuid, $3::timestamptz)',
    ],
    [
      'id',
      'desc',
      'id DESC, created_at DESC',
      '(id, created_at) < ($2::uuid, $3::timestamptz)',
    ],
  ] as const)(
    'sort=%s order=%s → ORDER BY %s, keyset %s',
    (sort, order, orderBy, after) => {
      const position =
        sort === 'createdAt'
          ? { lastSortValue: TS, lastTieBreaker: ID }
          : { lastSortValue: ID, lastTieBreaker: TS };
      const { sql, params } = buildUserListQuery(
        { ...BASE, sort, order },
        SNAPSHOT,
        position,
      );

      expect(flat(sql)).toContain(`AND ${after}`);
      expect(flat(sql)).toContain(`ORDER BY ${orderBy} LIMIT $4`);
      expect(params).toEqual([
        SNAPSHOT,
        position.lastSortValue,
        position.lastTieBreaker,
        21,
      ]);
    },
  );

  it('status is a parameter', () => {
    const { sql, params } = buildUserListQuery(
      { ...BASE, status: UserStatus.Blocked },
      SNAPSHOT,
    );

    expect(flat(sql)).toContain('AND status = $2');
    expect(params[1]).toBe('blocked');
  });

  it('email: an escaped literal prefix as a parameter', () => {
    const { sql, params } = buildUserListQuery(
      { ...BASE, searchBy: 'email', q: "a%'; DROP TABLE users; --" },
      SNAPSHOT,
    );

    expect(flat(sql)).toContain("AND email LIKE $2 ESCAPE '\\'");
    expect(sql).not.toContain('DROP');
    expect(params[1]).toBe("a\\%'; DROP TABLE users; --%");
  });

  it('displayName: the exact index expression, DB lower on both sides', () => {
    const { sql, params } = buildUserListQuery(
      { ...BASE, searchBy: 'displayName', q: 'Ада_' },
      SNAPSHOT,
    );

    expect(flat(sql)).toContain(
      "AND lower(normalize(display_name, NFC)) LIKE lower($2) ESCAPE '\\'",
    );
    expect(params[1]).toBe('Ада\\_%');
  });

  it('id: a canonical uuid is compared exactly through the PK', () => {
    const { sql, params } = buildUserListQuery(
      { ...BASE, searchBy: 'id', q: ID },
      SNAPSHOT,
    );

    expect(flat(sql)).toContain('AND id = $2::uuid');
    expect(params[1]).toBe(ID);
  });

  it.each([
    ['not a uuid', 'abc'],
    ['an uppercase uuid (not exactly the stored value)', ID.toUpperCase()],
  ])('id: %s → FALSE, never cast to uuid', (_label, q) => {
    const { sql, params } = buildUserListQuery(
      { ...BASE, searchBy: 'id', q },
      SNAPSHOT,
    );

    expect(flat(sql)).toContain('AND FALSE');
    expect(sql).not.toContain('id = ');
    expect(params).toEqual([SNAPSHOT, 21]);
  });
});

describe('positionOf', () => {
  const row = { id: ID, cursor_created_at: TS } as UserListRow;

  it('sort=createdAt → (created_at, id)', () => {
    expect(positionOf('createdAt', row)).toEqual({
      lastSortValue: TS,
      lastTieBreaker: ID,
    });
  });

  it('sort=id → (id, created_at)', () => {
    expect(positionOf('id', row)).toEqual({
      lastSortValue: ID,
      lastTieBreaker: TS,
    });
  });
});
