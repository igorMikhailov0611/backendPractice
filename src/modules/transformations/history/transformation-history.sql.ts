import { CURSOR_TIMESTAMP_SQL } from '@/core/pagination/cursor-timestamp';

import type { HistoryPosition } from './transformation-history-cursor';
import type { HistoryQuery } from './transformation-history-query';
import type {
  TransformationStatus,
  TransformationStorageStatus,
  TransformationType,
} from './transformation.entity';

export interface HistoryRow {
  id: string;
  type: TransformationType;
  source_format: string;
  target_format: string;
  status: TransformationStatus;
  input_size: number;
  output_size: number | null;
  duration_ms: number;
  error_code: string | null;
  storage_status: TransformationStorageStatus;
  stored_file_until: Date | null;
  created_at: Date;
  cursor_created_at: string;
}

/**
 * One page, served by IDX_transformations_user_created (user_id, created_at, id) read backwards: no
 * sort, and page 1000 costs the same as page 1. Selects `limit + 1` rows; the extra one only says
 * that there is a next page.
 *
 * Only the conditions that were asked for are in the text, and every value is a parameter. The other
 * filters are checked row by row while the index is read, within ONE user's rows.
 */
export function buildHistoryQuery(
  userId: string,
  query: HistoryQuery,
  position?: HistoryPosition,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const add = (value: unknown) => `$${params.push(value)}`;

  const where = [`user_id = ${add(userId)}::uuid`];
  if (query.type) where.push(`type = ${add(query.type)}`);
  if (query.sourceFormat) {
    where.push(`source_format = ${add(query.sourceFormat)}`);
  }
  if (query.targetFormat) {
    where.push(`target_format = ${add(query.targetFormat)}`);
  }
  if (query.status) where.push(`status = ${add(query.status)}`);
  if (query.createdAtFrom) {
    where.push(`created_at >= ${add(query.createdAtFrom)}::timestamptz`);
  }
  if (query.createdAtTo) {
    where.push(`created_at < ${add(query.createdAtTo)}::timestamptz`);
  }
  if (position) {
    where.push(
      `(created_at, id) < (${add(position.createdAt)}::timestamptz, ${add(position.id)}::uuid)`,
    );
  }

  const sql = `SELECT id, type, source_format, target_format, status, input_size, output_size,
       duration_ms, error_code, storage_status, stored_file_until, created_at,
       ${CURSOR_TIMESTAMP_SQL('created_at')} AS cursor_created_at
  FROM transformations
 WHERE ${where.join('\n   AND ')}
 ORDER BY created_at DESC, id DESC
 LIMIT ${add(query.limit + 1)}`;
  return { sql, params };
}
