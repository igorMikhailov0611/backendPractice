# Transformation History & Saved Results — Update Plan

## Context

History, `save=true`, download and retention already work. We built them as Part D of
[transformations_feature_implementation_plan.md](transformations_feature_implementation_plan.md) from spec §5 and our own
choices, because the mentor's docs were missing. That plan says: "If the docs arrive, they win." They have arrived:

- **2.3** "Viewing a user's file-transformation history" → [transformations_history_requirements.md](transformations_history_requirements.md)
- **2.4** "Saving transformation results to storage" → [transformations_storage_requirements.md](transformations_storage_requirements.md)

This plan changes the existing code to match them, and **replaces Part D** of the old plan. No new dependencies.

> 2.3 §1.3.3: "The permission is checked before the target lookup. After admission, a missing user receives **404**."
>
> 2.4 §1.3.1: "If the copy for saving cannot be created, the file is still returned, and history receives
> `storage_status=error`."

## What changes

| Topic | Now | Docs | Step |
| --- | --- | --- | --- |
| Another user's history | `GET /api/transformations/history?userId=`, needs `history` + `history_any` | `GET /admin/users/{userId}/transformations/history`, needs only `history_any`; Self takes no `userId` | 6 |
| Another user's file | `…/{itemId}/download?userId=` | `GET /admin/users/{userId}/transformations/history/{itemId}/download`, needs only `download_any` | 6 |
| Filters | none | `type`, `sourceFormat`, `targetFormat`, `status`, `createdAtFrom` (inclusive), `createdAtTo` (exclusive) | 5 |
| Cursor | HMAC-signed, snapshot, expires after 15 min | base64url of version, `createdAt`, `id`, `limit` and all filters | 5 |
| History item | `storageStatus` may be `null`; has `completedAt` | `storageStatus` always set; adds `hasStoredFile`, `fileExpiresAt`; no `completedAt` | 4 |
| Storage states | `null`, `pending`, `stored`, `failed`, `expired` | `not_requested`, `pending`, `available`, `error` | 3 |
| Storage columns | `storage_key`, `storage_status` | `stored_file_key`, `storage_status`, `stored_file_until`, `storage_error_code` | 3 |
| Download: pending | 409 `conflict` | 409 `file_not_ready` | 3 |
| Download: expired | 410 `gone` | 404 `not_found`, from the exact expiry time, even before the cleanup job runs | 3 |
| Response headers | none | `X-Transformation-Id`, `X-Save-Status` | 8 |
| Copy for saving fails | 503, no file | 200 with the file, history `error` | 8 |
| Upload queue | files in `kept/` | rows with `storage_status = 'pending'` | 9 |
| Copy lost before upload | `failed` after 24 h | `error` | 9 |
| History rows | kept until the account is deleted | deleted after 90 days, object first | 10 |
| Retention period | constant in code | configuration, 90 days by default | 2, 10 |
| Rate limit | global IP limit only | 60 history reads per user per minute → 429 | 7 |

**Already correct, stays:** `save` validation and its `false` default, the response not waiting for storage, random hidden
keys, the 503 for a missing object, storage → temp file → client on download, object-before-row deletion, the user
eraser, permission seeds, keyset order and its index.

**Breaking for API clients:** `?userId=` is removed (→ 400), and so is `completedAt`; `storageStatus` values change; 410
becomes 404; cursors issued before the update stop working (→ 400, start again from the first page).

## Decisions

Where the docs are silent or conflict with the spec. Confirmed with you: the unsigned cursor, expired → `not_requested`,
and a single API instance.

| Topic | Decision and reason |
| --- | --- |
| **Unsigned cursor** | Spec §5 wants HMAC and `snapshotAt`; doc 2.3 §1.3.5 lists the exact contents and has neither. The doc wins. It is safe because a forged cursor only moves the position inside rows the caller may already read: `user_id` and RBAC are applied on every request. A snapshot adds nothing to a newest-first list, since each page only goes further back |
| **Expired file → `not_requested`** | The docs say "clear the storage fields" and their enum has no "expired". So after cleanup a row looks as if it was never saved. The existing `expired` rows become `not_requested` too |
| **Two retention periods** | File: `TRANSFORM_RESULT_RETENTION_DAYS`. Row: `TRANSFORM_HISTORY_RETENTION_DAYS`, counted from `created_at`. `stored_file_until` is the earlier of the two ends, so `fileExpiresAt` never promises a file whose row is deleted sooner |
| Temporary storage failure | Retry every 15 s for 24 h (as now), then `error`. The adapter cannot tell temporary from permanent failures, so 24 h is our definition of permanent |
| Lost copy | `error` at the first pass that finds the file missing. An unreadable folder is not "missing": it is retried. We run a single API instance. Before adding a second one, both must share `TRANSFORM_TEMP_DIR`, or one would mark the other's waiting copies as lost |
| `storage_error_code` | `copy_failed` (could not keep a copy), `copy_lost`, `storage_unavailable` (24 h passed). Internal, never in a response |
| Object of an `error` row | A timed-out upload may still have arrived, so the key stays and the object is deleted together with the row |
| `hasStoredFile` | `available` and not past `stored_file_until`, so it always agrees with what the download would answer |
| Admin on their own id | The admin routes always need the `_any` action, also for the caller's own id |
| Rate limit scope | Self and Admin history reads share one budget per caller. Downloads are not counted: the doc limits "a history read" |
| Filter values | Unknown format → 400. Known formats that never occur together (`type=image&sourceFormat=csv`) → an empty page. Dates must be UTC with `Z`; `createdAtFrom >= createdAtTo` → 400 |
| Cursor error code | 400 `invalid_cursor`, as in the user list |

## Schema (one new migration, `AlignTransformationStorage`)

The three committed migrations are not edited.

1. Rename `storage_key` → `stored_file_key` (and its unique index); add `stored_file_until timestamptz`,
   `storage_error_code varchar(64)`.
2. Replace the enum type and map the data: `NULL`/`expired` → `not_requested`, `stored` → `available`, `failed` → `error`.
   Then `storage_status` becomes `NOT NULL DEFAULT 'not_requested'`. Old `available` rows get `created_at + 90 days`; old
   `error` rows get `storage_unavailable`.
3. Replace the CHECKs:

| `storage_status` | `stored_file_key` | `stored_file_until` | `storage_error_code` |
| --- | --- | --- | --- |
| `not_requested` | `NULL` | `NULL` | `NULL` |
| `pending` | set | `NULL` | `NULL` |
| `available` | set | set | `NULL` |
| `error` | set, or `NULL` for `copy_failed` | `NULL` | set |

   Any state except `not_requested` still requires `status = 'success'`.

4. Indexes: `(storage_status, stored_file_until)` from 2.4 §1.6 replaces both partial ones and serves the upload and the
   file cleanup. `(created_at)` is new: the row cleanup looks across all users, and `(user_id, created_at, id)` cannot
   serve that.

`down()` maps the states back, but it cannot tell `expired` from `not_requested`: both become `NULL`. A `copy_failed` row
has no key, so it also becomes `NULL`.

## Endpoints

```
GET /api/transformations/history                                             transformations@history
GET /api/transformations/history/{itemId}/download                           transformations@download
GET /admin/users/{userId}/transformations/history                            transformations@history_any
GET /admin/users/{userId}/transformations/history/{itemId}/download          transformations@download_any
```

**Why two routes are better than `?userId=`:** the permission is declared on the route, so the global guard refuses before
any handler code runs. The Self route has no user parameter at all, so nobody can forget to check it (IDOR).

- `TransformationHistoryController` loses `userId` and `OwnershipService`. A new `AdminTransformationHistoryController`
  handles the admin routes. Both call the same history service and `SavedResultReader`.
- `HistoryQueryDto` holds the filters. The allowed formats come from the registered directions, so the filter and
  `/formats` cannot disagree.
- **Cursor:** `TransformationHistoryCursor` becomes a small codec without keys. Its payload is `{v, createdAt, id, query}`,
  with an absent filter written as `null`. Decoding treats it as untrusted input: length cap, exact keys, a real
  timestamp, a UUID, then equality with the current query. `SignedListCursor` stays in `core/pagination` for the user list.
- **SQL:** each filter is a bound parameter, added only when present. The 2 s query timeout stays.

## Saving

```
convert → keep a copy → INSERT row (pending, key) → 200 + file + headers
             └ fails → INSERT row (error, copy_failed) → 200 + file, X-Save-Status: error

every 15 s:  1 pending for over 24 h → error, storage_unavailable
             2 pending rows, oldest first, in batches:
                 copy missing → error, copy_lost
                 upload under the same key → available + stored_file_until → delete the copy
                 storage unavailable → stays pending; stop when a whole batch fails
             3 copies in kept/ without a pending row, older than 5 min → delete (and the object, if there is no row)
```

- Pass 3 remains necessary: a crash between "keep the copy" and "insert the row" leaves a file that no row mentions.
- If the row disappears during its upload (account deleted), the uploader still deletes the object it has just written.
- A failed history insert is still a 503 without a result; only a failed **copy** no longer is.
- The two new headers must be listed in CORS `exposedHeaders` in [main.ts](../src/main.ts). Otherwise the browser hides
  them from `response.headers.get()` in a cross-origin frontend, although they are visible in the Network tab.

## Retention

`SavedResultRetention` becomes `TransformationRetention`: every 24 h and once at start, in batches of 20.

1. **Files:** `available` and past `stored_file_until` → delete the object → reset the storage fields to `not_requested`.
2. **Rows:** `created_at` older than the history period → delete the object if the row has a key → delete the row.
   Rows without a key go separately, 500 per statement, so they are deleted even while storage is down.

`pending` rows are skipped, however old: the uploader may be writing their object at that moment. It settles each one within
24 h, and the next run deletes the row.

`not_found` counts as deleted. A file that cannot be deleted keeps its row and is retried by the next run.

**Why the object goes first:** the row holds the only copy of the key. In the other order, a crash in between leaves a
private file that nobody can find again.

## Config (types + Joi + `.env.example`)

| Key | Default |
| --- | --- |
| `TRANSFORM_RESULT_RETENTION_DAYS` | 90 |
| `TRANSFORM_HISTORY_RETENTION_DAYS` | 90 |
| `TRANSFORM_HISTORY_RATE_LIMIT` | 60 per user per minute (raised in the e2e environment) |

## Audit

- `transformations.history actorUserId scope [targetUserId] filters limit count result durationMs`. `targetUserId` only for
  an allowed admin request; `filters` lists the names used, not their values. Never the cursor.
- `transformation.download`: the same `actorUserId scope [targetUserId]`, then `transformationId size result durationMs`.
- `transformation.save` / `.delete` (background jobs): `userId transformationId size result durationMs`.
  `.delete` starts with `target=file` (the row stays) or `target=history` (the row goes too).
- Never the key, path or bucket. Failures get the same line, with our error code as `result`.
- `TransformationsEraser` keeps logging nothing: deletion doc §1.5 forbids identifiers there.

## Steps

After each step: `npm run build`, related tests, a manual check, and a per-file explanation. Every step leaves the app
working.

| # | Step | Verify |
| --- | --- | --- |
| 1 | Save both docs in `docs/`; update the CLAUDE.md exception, which now says no mentor doc covers this; mark Part D as replaced | links open |
| 2 | Three config keys | `config.validation.spec.ts` |
| 3 | Migration and entity; recorder, eraser, uploader, retention and reader use the new states; `file_not_ready`; remove `gone` | `migration:run` / `revert` / `run` with one row in each old state; CHECKs refuse bad rows; expired but not yet cleaned → 404 |
| 4 | History item shape | e2e: each state gives the right three fields; no key or error code in the body |
| 5 | Filters and the new cursor | unit: damaged, oversized, impossible date. e2e: every filter, both date bounds, equal `createdAt`, changed filter or `limit` → 400, empty page |
| 6 | Admin controller; remove `?userId=`; audit lines | e2e: no permission → the same 403 for a real and an unknown user; with it, unknown → 404; `history_any` alone is enough; Self with `userId` → 400 |
| 7 | Rate limit on both history routes | e2e: request 61 → 429; Self and Admin share the budget; a 403 costs nothing |
| 8 | Headers, CORS, copy failure → 200 | e2e: `not_requested`, `pending`, `error`; the file is complete in all three |
| 9 | Row-driven uploader | e2e: upload repeated under the same key → one object; lost copy → `error`; storage down, then back; account deleted during upload |
| 10 | Retention of files and rows | e2e: just before and after the limit; object already gone; storage down → row stays; other users untouched |
| 11 | OpenAPI, full check | `openapi.e2e-spec.ts`; `npm run lint && npm run test:cov && npm run test:e2e`, coverage ≥ 80% |

## Before step 3

The local database has not run the last three migrations (`AddTransformationStorage` and the two index ones), and its
`transformations` table is empty. Run `npm run migration:run` first. To test the data mapping, insert one row per old state
before running the new migration.

## End-to-end check

```bash
# cookies.txt / admin.txt come from a normal POST /auth/login
curl -i -b cookies.txt -F file=@people.csv -F targetFormat=json -F save=true localhost:3000/api/convert
#   X-Transformation-Id: <id>    X-Save-Status: pending
curl -b cookies.txt 'localhost:3000/api/transformations/history?type=file&status=success&limit=5'
#   after up to 15 s: storageStatus=available, hasStoredFile=true, fileExpiresAt set
curl -OJ -b cookies.txt localhost:3000/api/transformations/history/<id>/download
curl -b admin.txt localhost:3000/admin/users/<userId>/transformations/history
curl -i -b cookies.txt localhost:3000/admin/users/<userId>/transformations/history    # 403
```

## Out of scope

A storage quota per user; a limit for `kept/` while storage is down; restoring an expired file; a retry button for a failed
save (2.4: "the user can repeat the transformation").
