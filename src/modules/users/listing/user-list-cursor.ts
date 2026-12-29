import type { CursorKeyRing } from '@/core/config/config.validation';
import { SignedListCursor } from '@/core/pagination/signed-list-cursor';

import type { NormalizedListQuery } from './user-list.types';

export {
  CURSOR_CLOCK_SKEW_MS,
  CURSOR_TTL_MS,
  invalidCursor,
  type ListPosition,
  type ListWalk,
  type VerifiedCursor,
} from '@/core/pagination/signed-list-cursor';

/** Cursors of `GET /admin/users` (listing doc 1.3.2). All the work is in SignedListCursor. */
export class UserListCursor extends SignedListCursor<NormalizedListQuery> {
  constructor(ring: CursorKeyRing, activeKid: string, now?: () => number) {
    super(
      {
        signatureDomain: 'users-list-cursor',
        queryTagDomain: 'users-list-query',
        canonicalQuery: (query) => [
          query.limit,
          query.searchBy ?? null,
          query.q ?? null,
          query.status ?? null,
          query.sort,
          query.order,
        ],
      },
      ring,
      activeKid,
      now,
    );
  }
}
