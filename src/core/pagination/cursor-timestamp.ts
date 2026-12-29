/**
 * `created_at` as the cursor needs it: UTC with all 6 fraction digits. A JS `Date` would cut the
 * microseconds, and the keyset `(created_at, id) < (:a, :b)` would then skip rows inside that gap.
 */
export const CURSOR_TIMESTAMP_SQL = (column: string): string =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
