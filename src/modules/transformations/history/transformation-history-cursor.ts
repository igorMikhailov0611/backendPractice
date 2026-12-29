import type { CursorKeyRing } from '@/core/config/config.validation';
import {
  type CursorQuery,
  SignedListCursor,
} from '@/core/pagination/signed-list-cursor';

/** One user's history, newest first. The order is fixed: the index serves exactly this one. */
export interface HistoryQuery extends CursorQuery {
  userId: string;
  limit: number;
  sort: 'createdAt';
  order: 'desc';
}

/**
 * Cursors of `GET /api/transformations/history`. `userId` is part of the signed query, so a cursor from
 * one user's history is refused for another's.
 */
export class TransformationHistoryCursor extends SignedListCursor<HistoryQuery> {
  constructor(ring: CursorKeyRing, activeKid: string, now?: () => number) {
    super(
      {
        signatureDomain: 'transformations-history-cursor',
        queryTagDomain: 'transformations-history-query',
        canonicalQuery: ({ userId, limit, sort, order }) => [
          userId,
          limit,
          sort,
          order,
        ],
      },
      ring,
      activeKid,
      now,
    );
  }
}
