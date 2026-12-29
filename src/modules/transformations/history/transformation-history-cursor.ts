import { invalidCursor } from '@/core/pagination/signed-list-cursor';

import {
  canonicalUtc,
  type HistoryQuery,
} from './transformation-history-query';

/** The last row of a page; the next page starts right after it. */
export interface HistoryPosition {
  /** With all 6 fraction digits, as CURSOR_TIMESTAMP_SQL prints it. */
  createdAt: string;
  id: string;
}

const VERSION = 1;
/** Checked before any decoding. A cursor with every filter set is about 500 characters. */
const MAX_LENGTH = 1024;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
/** As Postgres prints a uuid: lowercase. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Written field by field: always the same order, and an absent filter is an explicit `null`. */
const canonicalQuery = (query: HistoryQuery) => ({
  limit: query.limit,
  type: query.type,
  sourceFormat: query.sourceFormat,
  targetFormat: query.targetFormat,
  status: query.status,
  createdAtFrom: query.createdAtFrom,
  createdAtTo: query.createdAtTo,
});

const serialize = (position: HistoryPosition, query: HistoryQuery): string =>
  JSON.stringify({
    v: VERSION,
    createdAt: position.createdAt,
    id: position.id,
    query: canonicalQuery(query),
  });

/**
 * Cursor of the transformation history (history doc 1.3.5): base64url of the version, the last row's
 * position and the query it belongs to.
 *
 * NOT signed, unlike the user list's: anyone can read and forge it. That gains nothing, because it only
 * says where to continue. Whose rows are read comes from the session or the checked admin path, on every
 * page. It must therefore never carry a user id or anything else that decides about access.
 */
export const encodeHistoryCursor = (
  position: HistoryPosition,
  query: HistoryQuery,
): string => Buffer.from(serialize(position, query)).toString('base64url');

/**
 * The position in a cursor, checked like any other input: the values go into SQL as parameters, and a
 * value Postgres cannot read would be a 500.
 *
 * The last check does most of the work: the cursor must be exactly what we would have issued for this
 * position and the CURRENT query. So extra keys, another version, another spelling and a changed filter
 * or `limit` all fail there.
 * @throws ApiException 400 `invalid_cursor`, the same for every reason.
 */
export function decodeHistoryCursor(
  raw: string,
  query: HistoryQuery,
): HistoryPosition {
  if (raw.length > MAX_LENGTH) throw invalidCursor();
  let payload: Partial<HistoryPosition> | null;
  try {
    payload = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8'),
    ) as Partial<HistoryPosition> | null;
  } catch {
    throw invalidCursor();
  }

  const { createdAt, id } = payload ?? {};
  if (
    typeof createdAt !== 'string' ||
    typeof id !== 'string' ||
    !TIMESTAMP.test(createdAt) ||
    !canonicalUtc(`${createdAt.slice(0, 23)}Z`) ||
    !UUID.test(id)
  ) {
    throw invalidCursor();
  }
  const position = { createdAt, id };
  if (raw !== encodeHistoryCursor(position, query)) throw invalidCursor();
  return position;
}
