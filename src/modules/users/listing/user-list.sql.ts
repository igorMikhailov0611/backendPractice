import type { ListPosition } from './user-list-cursor';
import type {
  ListOrder,
  ListSort,
  NormalizedListQuery,
} from './user-list.types';

/**
 * `created_at` as the cursor needs it: UTC with all 6 fraction digits. A JS `Date` would cut the
 * microseconds, and the keyset `(created_at, id) < (:a, :b)` would then skip rows inside that gap.
 */
export const CURSOR_TIMESTAMP_SQL = (column: string): string =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** First page: the DB clock (listing doc 1.3.1 step 4), in the same format as the cursor. */
export const SNAPSHOT_SQL = `SELECT ${CURSOR_TIMESTAMP_SQL('now()')} AS "snapshotAt"`;

/** A uuid as Postgres prints it. Anything else can never equal `users.id` exactly. */
const CANONICAL_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Ordering {
  orderBy: string;
  /** The keyset condition "strictly after the last row", in the ORDER BY's own direction. */
  after: (sortValue: string, tieBreaker: string) => string;
}

/**
 * The 2×2 whitelist (listing doc "Search, indexes, and the query plan"). The client picks a KEY;
 * the SQL text is always one of these four. Each matches an index from migration AddUserListIndexes
 * (or the PK for `id`), and the row comparison `(a, b) < (x, y)` is one index range, not an OR.
 */
const ORDERINGS: Record<ListSort, Record<ListOrder, Ordering>> = {
  createdAt: {
    asc: {
      orderBy: 'created_at ASC, id ASC',
      after: (ts, id) => `(created_at, id) > (${ts}::timestamptz, ${id}::uuid)`,
    },
    desc: {
      orderBy: 'created_at DESC, id DESC',
      after: (ts, id) => `(created_at, id) < (${ts}::timestamptz, ${id}::uuid)`,
    },
  },
  id: {
    asc: {
      orderBy: 'id ASC, created_at ASC',
      after: (id, ts) => `(id, created_at) > (${id}::uuid, ${ts}::timestamptz)`,
    },
    desc: {
      orderBy: 'id DESC, created_at DESC',
      after: (id, ts) => `(id, created_at) < (${id}::uuid, ${ts}::timestamptz)`,
    },
  },
};

/** `LIKE` treats `%`, `_` (and the escape `\`) as special: escape them so `q` is a literal prefix. */
export const escapeLikePrefix = (q: string): string =>
  `${q.replace(/[\\%_]/g, '\\$&')}%`;

/** A raw row of `buildUserListQuery`: the 7 profile sources + the precise cursor timestamp. */
export interface UserListRow {
  id: string;
  email: string;
  display_name: string | null;
  photo_key: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
  cursor_created_at: string;
}

/**
 * One page query (listing doc 1.3.1 steps 6–7). Every client value is a `$n` parameter; the only
 * text that varies is chosen from fixed strings above. Selects `limit + 1` rows: the extra row
 * only says "there is a next page" and is never returned.
 */
export const buildUserListQuery = (
  query: NormalizedListQuery,
  snapshotAt: string,
  position?: ListPosition,
): { sql: string; params: unknown[] } => {
  const params: unknown[] = [];
  const param = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  // Rows created after the first page never appear in this walk (listing doc "Cursor pagination").
  const where = [`created_at < ${param(snapshotAt)}::timestamptz`];

  if (query.status !== undefined) {
    where.push(`status = ${param(query.status)}`);
  }

  if (query.searchBy === 'id' && query.q !== undefined) {
    // Exact, no conversion: only the canonical lowercase form can equal a stored uuid. A non-uuid
    // never reaches the `::uuid` cast, which would fail with 22P02 → 500.
    where.push(
      CANONICAL_UUID.test(query.q) ? `id = ${param(query.q)}::uuid` : 'FALSE',
    );
  } else if (query.searchBy === 'email' && query.q !== undefined) {
    // The DTO already lowercased `q`; the column is lowercase by CHK_users_email_normalized.
    where.push(`email LIKE ${param(escapeLikePrefix(query.q))} ESCAPE '\\'`);
  } else if (query.searchBy === 'displayName' && query.q !== undefined) {
    // Exactly the index expression of users_list_name_prefix_idx; the DB `lower` on both sides, so
    // JS and Postgres case rules can never disagree.
    where.push(
      `lower(normalize(display_name, NFC)) LIKE lower(${param(escapeLikePrefix(query.q))}) ESCAPE '\\'`,
    );
  }

  const ordering = ORDERINGS[query.sort][query.order];
  if (position) {
    where.push(
      ordering.after(
        param(position.lastSortValue),
        param(position.lastTieBreaker),
      ),
    );
  }

  const sql = `SELECT id, email, display_name, photo_key, status, created_at, updated_at,
       ${CURSOR_TIMESTAMP_SQL('created_at')} AS cursor_created_at
  FROM users
 WHERE ${where.join('\n   AND ')}
 ORDER BY ${ordering.orderBy}
 LIMIT ${param(query.limit + 1)}`;

  return { sql, params };
};

/** The cursor position of a returned row: (sort value, tie-breaker) for the chosen sort. */
export const positionOf = (sort: ListSort, row: UserListRow): ListPosition =>
  sort === 'createdAt'
    ? { lastSortValue: row.cursor_created_at, lastTieBreaker: row.id }
    : { lastSortValue: row.id, lastTieBreaker: row.cursor_created_at };
