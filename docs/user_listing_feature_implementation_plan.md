# User Listing Feature — Implementation Plan

## Context

Seventh feature: `GET /admin/users` returns stable pages of the 7-field safe profile to an active holder of
`users@list`. It uses keyset pagination, a signed composite cursor and a whitelist for search, filter and sort. It
adds only indexes: no new tables or columns. It reuses `toSafeProfile`, `UserThrottleGuard` and the
`distinctSecrets` rule from [user_update_feature_implementation_plan.md](user_update_feature_implementation_plan.md).

**Source of truth.** The mentor's [user_listing_requirements.md](user_listing_requirements.md) ("3.1.7 Viewing the
list of all users") wins over [technical_specification.md](technical_specification.md) §4 "Admin User Listing".

> Listing 1.3.1 step 2: "Check the current `users@list`. If it is missing, return **403** before search validation
> and the query to `users`."

## Where we depart from the spec

| Topic | Spec §4 | Decision (doc wins) |
| --- | --- | --- |
| Filters | `status`, `created_after`, `created_before`, substring `search` over email + name | `searchBy` = `id` (exact) \| `email` \| `displayName` (literal prefix ≥ 3); one `status`; `sort` `createdAt\|id`; `order` `asc\|desc` |
| `snapshotAt` | client may send it | server-only, from the DB clock, inside the signed cursor |
| Cursor | HMAC-signed | + version, `kid` key ring, 15-min TTL fixed at the first page, keyed `queryTag` |

## Schema (migration `AddUserListIndexes`, hand-written)

`users_list_created_id_idx (created_at, id)`, `users_list_status_created_id_idx (status, created_at, id)`,
`users_list_status_id_created_idx (status, id, created_at)`, `users_list_email_prefix_idx (email text_pattern_ops)`,
`users_list_name_prefix_idx (lower(normalize(display_name, NFC)) text_pattern_ops) WHERE display_name IS NOT NULL`.

## `GET /admin/users` — `@RequirePermission('users', 'list')`

Nest runs guards (401 → 403) before the query DTO pipe (400), so no search work happens without `users@list`.

1. `ListUsersQueryDto`: `cursor, limit (1–100, default 20), searchBy, q, status, sort (createdAt|id), order (asc|desc)`.
   Every field `@IsString`, which rejects repeated params (Fastify turns them into arrays); unknown → 400; `searchBy`
   and `q` both or neither; per-field `q` rules (id regex; email trim + lower, 3–254 visible ASCII; name trim + NFC,
   3–80 code points, no control chars).
2. `UserListCursor` (pure; key ring and clock injected): payload
   `{v: 1, kid, sort, order, snapshotAt, lastSortValue, lastTieBreaker, queryTag, issuedAt, expiresAt}` → canonical JSON →
   base64url `.` HMAC(`users-list-cursor` ‖ payload); `queryTag` = HMAC(`users-list-query` ‖ canonical normalized
   params incl. `limit`). Any failure → 400 `invalid_cursor` with no detail; `timingSafeEqual`.
3. Service, in a tx with `SET LOCAL statement_timeout = '2s'` (57014 → 503): first page `SELECT now()` = snapshotAt;
   `ORDER BY` from a 2×2 whitelist map; row comparison `(created_at, id) < (:a, :b)` (or `>`, or `(id, created_at)`);
   `created_at < :snapshot`; filters as parameters; prefix via `LIKE :p ESCAPE '\'` with `%`, `_`, `\` escaped; select
   only the 7 profile columns; `LIMIT limit + 1`.
4. Project with `toSafeProfile`; extra row → sign the cursor from the last returned item, else `nextCursor: null`.
   200 `{items, nextCursor}`.
5. Rate limits: 60 / actor / min (`UserThrottleGuard`) + 120 / IP / min (named throttler).

## Config

| Key | Default | Notes |
| --- | --- | --- |
| `USER_LIST_CURSOR_ACTIVE_KEY_ID` | — (required) | must be present in the ring |
| `USER_LIST_CURSOR_HMAC_KEYS` | — (required) | `kid:base64,kid:base64`; each ≥ 32 B, unique kids, distinct from every other key; else boot fails. Keep a rotated-out key ≥ 15 min 30 s |
| `USER_LIST_RATE_LIMIT_USER` | 60 | per actor per minute |
| `USER_LIST_RATE_LIMIT_IP` | 120 | per IP per minute |

## Audit (doc 1.5)

`users.list actorUserId params=searchBy,status,sort,order limit=… count=… hasNext=… durationMs=…`, plus
`users.list_timeout` and `users.list_invalid_cursor`. Never `q`, the cursor, the URL or items.

## Steps

| # | Step | Verify |
| --- | --- | --- |
| C1 | Index migration | `\di`; `EXPLAIN` shows each query shape on its index |
| C2 | Config key ring | `config.validation.spec.ts` |
| C3 | `UserListCursor` sign / verify / queryTag | unit: tamper, expiry, unknown kid, future issuedAt, rotated key still valid |
| C4 | Query DTO | unit on every rule |
| C5 | Service + controller | e2e: empty page, equal `createdAt` (fixed timestamps) with no repeats, both directions × both sorts, `%` / `_` literal, status filter, all 5 statuses in items, snapshot excludes new rows, changed param + old cursor → 400 |
| C6 | Timeout, rate limits, audit, OpenAPI, coverage | e2e + `test:cov` |

## Out of scope

`totalCount`, page numbers, a previous cursor, substring / fuzzy search, a historical snapshot of mutable fields.
