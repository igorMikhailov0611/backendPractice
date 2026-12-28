import { UserStatus } from '../entities/user.entity';

/**
 * Shared shapes of `GET /admin/users` (listing doc 1.3.1). The whitelists are runtime arrays, so the
 * DTO (C4), the cursor (C3) and the service's ORDER BY map (C5) all check against the same values.
 */
export const LIST_SORTS = ['createdAt', 'id'] as const;
export type ListSort = (typeof LIST_SORTS)[number];

export const LIST_ORDERS = ['asc', 'desc'] as const;
export type ListOrder = (typeof LIST_ORDERS)[number];

export const LIST_SEARCH_FIELDS = ['id', 'email', 'displayName'] as const;
export type ListSearchField = (typeof LIST_SEARCH_FIELDS)[number];

/**
 * The query AFTER the DTO has normalized it (defaults applied, `q` trimmed + lowercased / NFC).
 * Both the first page and every next page hash exactly this into `queryTag`.
 */
export interface NormalizedListQuery {
  limit: number;
  searchBy?: ListSearchField;
  q?: string;
  status?: UserStatus;
  sort: ListSort;
  order: ListOrder;
}
