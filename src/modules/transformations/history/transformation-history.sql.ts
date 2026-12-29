import { CURSOR_TIMESTAMP_SQL } from '@/core/pagination/cursor-timestamp';
import type { ListPosition } from '@/core/pagination/signed-list-cursor';

import type { HistoryQuery } from './transformation-history-cursor';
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
  storage_status: TransformationStorageStatus | null;
  created_at: Date;
  completed_at: Date;
  cursor_created_at: string;
}

/**
 * One page, served by IDX_transformations_user_created (user_id, created_at, id) read backwards: no
 * sort, and page 1000 costs the same as page 1. Selects `limit + 1` rows; the extra one only says
 * that there is a next page.
 */
export function buildHistoryQuery(
  { userId, limit }: HistoryQuery,
  snapshotAt: string,
  position?: ListPosition,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [userId, snapshotAt, limit + 1];
  let after = '';
  if (position) {
    params.push(position.lastSortValue, position.lastTieBreaker);
    after = '\n   AND (created_at, id) < ($4::timestamptz, $5::uuid)';
  }
  const sql = `SELECT id, type, source_format, target_format, status, input_size, output_size,
       duration_ms, error_code, storage_status, created_at, completed_at,
       ${CURSOR_TIMESTAMP_SQL('created_at')} AS cursor_created_at
  FROM transformations
 WHERE user_id = $1::uuid
   AND created_at <= $2::timestamptz${after}
 ORDER BY created_at DESC, id DESC
 LIMIT $3`;
  return { sql, params };
}
