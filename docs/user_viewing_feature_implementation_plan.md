# User Viewing Feature — Implementation Plan

## Context

Fourth feature of the project. Authentication establishes *who* sent the request. Authorization + RBAC decide
*whether* that user may run the operation. This feature returns the **user profile** and the **profile photo**
without leaking internal or secret data.

RBAC step 12 already shipped a minimal `GET /users/{userId}` ([users.controller.ts](../src/modules/users/users.controller.ts)).
It runs `@RequirePermission('users', 'read')` → `OwnershipService.assertOwnerOrAny` (`read_any`) → UUID check →
`findById` → `toSafeProfile`, with `displayName` and `photoUrl` hard-coded to `null`. So most of this feature is
**delta work** on that endpoint. On top of it come a new photo endpoint, a storage boundary, per-user rate limits
and audit lines.

**Source of truth.** For viewing a profile and its photo, the mentor's
[user_viewing_requirements.md](user_viewing_requirements.md) ("2.1.4 Viewing user data") is the source of truth.
Where it disagrees with [technical_specification.md](technical_specification.md), the mentor's doc wins. The spec
still covers what the doc leaves open: the error `code` values and the response shape from §1, and the 7-field
`SafeProfileDto` from §4.

**Sections implemented:**
- Viewing doc §1.1–1.6 and the theory sections ("Model", "Normal form", "Concepts").
- Spec §4 "Safe Profile Contract", plus the `GET /users/{userId}` and `GET /users/{userId}/photo` items of "Profile & Avatar Operations".
- Spec §1 "Technology Stack" → `StorageAdapter`, only the `local-storage` part for now.

> Viewing 1.3.1: "Check the current `users@read`. If it is missing, return **403** without looking up the target user."
> "If the identifiers differ, check the current `users@read_any`. If it is missing, return **403** without looking up the target."
> Viewing 1.3.2: "If the row contains a key but the object is missing, the operation returns **503**, because this is a consistency failure and not the 'photo is not set' state."

## Where we depart from the spec or from today's code

| Topic | Spec / today | Decision |
| --- | --- | --- |
| Foreign id without `users@read_any` | Spec table and RBAC plan: **403 `ownership_denied`** | **403 `permission_denied`** (doc diagram; developer's decision). Changed in the shared `OwnershipService`, so later `*_any` routes use it too |
| `userId` format | Today: UUID only, checked *after* ownership; the id is lowercased first | 1–128 ASCII `[A-Za-z0-9_-]` → else **400 `bad_request`**. Compared with `actorUserId` **without conversion** |
| A valid-format id that is not a UUID | — | **404** after every permission check, **without a DB query** (Postgres would raise `22P02` on the `uuid` column → 500) |
| `photoUrl` | Spec: `/users/{userId}/photo` (relative) | Absolute: `PUBLIC_API_BASE_URL + /users/{id}/photo`. `null` when there is no key, or the status is `deleting` / `deleted` |
| What the profile query selects | Today: `findOneBy` loads every column, `password_hash` included | Explicit `select` of the 7 profile columns + `photo_key`. The photo query selects `id, status, photo_key` |
| Storage | Spec: `local-storage` in dev/test, `s3-storage` in production | Interface + local adapter (Step 5), then the S3 adapter (Step 10). `STORAGE_DRIVER` picks one at startup; production must set `s3` explicitly, and the local driver is refused there. Dev/test run SeaweedFS as the S3-compatible store: MinIO no longer publishes images that can be pulled without a login, and the adapter only speaks the S3 API |
| Rate limit | Only the global per-IP limit | Per **user**: 120/min for the user's own profile and photo, 60/min for someone else's. Configurable, so e2e tests can lower it |
| Display-name write rules | Doc: trim, NFC, 1–80 code points, no control chars | Belong to **profile editing**. Here: only the DB `CHECK` as a safety net |

## Request order

```
global:  Throttler(IP) → RouteDeclaration → AccessToken → Csrf → Permission(users@read)
route:   ProfileThrottler(userId, self|foreign)
pipe:    UserIdParamDto (400)
handler: Ownership(users@read_any if foreign → 403) → isUUID? (else 404) → select → 404 | 200
```

- 401 → 403 base → 400 format → 403 `read_any` → 404. The format check says nothing about whether an id
  exists, so it is safe to run it after the guards (Nest pipes always run after guards).
- The per-user limit needs `request.user`, which `AccessTokenGuard` sets. The global throttler runs **before** it
  (`ThrottlerModule` is imported before `AuthModule`), so the profile limit is a **route-level** `@UseGuards`.
  Nest runs route guards after every global guard.

## Schema change (`users`)

| Column | Type | Constraint |
| --- | --- | --- |
| `display_name` | `varchar(320) NULL` | `CHECK (display_name IS NULL OR (char_length(display_name) BETWEEN 1 AND 80 AND display_name IS NFC NORMALIZED AND display_name !~ '[\x00-\x1F\x7F-\x9F]'))` |
| `photo_key` | `varchar(512) NULL` | `UNIQUE` (Postgres allows many NULLs under UNIQUE) |

`photoUrl` is **not** stored. It is computed from `photo_key`, `id` and config, which keeps `users` in BCNF
(doc "Normal form").

## Endpoints

### `GET /users/{userId}` → 200 | 400 | 401 | 403 | 404 | 429 | 503
1. `@RequirePermission('users', 'read')` → 403 `permission_denied`.
2. `ProfileThrottleGuard` → 429 `rate_limit_exceeded`.
3. `UserIdParamDto` → 400 `bad_request`.
4. `OwnershipService.assertOwnerOrAny(read_any)` → 403 `permission_denied`.
5. The id is not a UUID → 404. Otherwise `findProfileById` → 404, or `toSafeProfile(row, PUBLIC_API_BASE_URL)`.

### `GET /users/{userId}/photo` → 200 (image/webp) | 400 | 401 | 403 | 404 | 429 | 503
Steps 1–4 as above. Then:
- `findPhotoRefById`: no row, `photo_key = null`, or status `deleting`/`deleted` → **404 without calling storage**.
- `storage.read(key)`:
  - `found` → stream it with `Content-Type: image/webp`, `X-Content-Type-Options: nosniff` and `Cache-Control: private, max-age=300`;
  - `not_found` → 503 `service_unavailable` + `users.photo_inconsistent`;
  - `unavailable` → 503 `service_unavailable` + `storage.unavailable`.

## Storage boundary (`src/core/storage/`)

- `StorageAdapter` (an abstract class, used as the DI token): `read(key)` → `found {stream}` | `not_found` | `unavailable`; `delete(key)`.
- Key shape shared by every driver (`isWellFormedKey`): keys that are empty, start with `/`, or contain a `..`
  segment, a backslash or NUL are rejected → `not_found`, without touching the storage.
- `LocalStorageAdapter`: root directory from `STORAGE_LOCAL_ROOT`, plus a root-prefix check (path traversal).
  `ENOENT` → `not_found`, any other error → `unavailable`.
- `S3StorageAdapter`: one bucket. Only the error name `NoSuchKey` → `not_found`; everything else (`NoSuchBucket`,
  403s, timeouts, network) → `unavailable`, logged by name only. Timeouts set explicitly (the SDK has none).
  `delete` of a missing key reports `deleted` (S3 answers 204 either way).
- The key, the path, the bucket and the storage headers never reach a response or a log line.

## Audit (doc 1.5)

`users.read op=profile|photo scope=self|foreign actorUserId=… [targetUserId=…] result=ok|not_found durationMs=…`
- Logged: foreign successes and 404s. Self successes are not.
- Denials are already logged by `rbac.denied` and `ownership.denied`, without the target id.
- 429s are already logged by `rate_limit.exceeded`.
- Also logged: `storage.unavailable` and `users.photo_inconsistent`.
- Never logged: email, displayName, photoUrl, photo_key, photo bytes, cookies, JWTs, the response body.

## Config

| Key | Default | Notes |
| --- | --- | --- |
| `PUBLIC_API_BASE_URL` | — (required) | `https` required in production, `http` allowed otherwise; no trailing slash |
| `STORAGE_DRIVER` | `local`; **none in production** | `local` \| `s3`. Production must set `s3` explicitly (a default would boot single-instance storage) |
| `STORAGE_LOCAL_ROOT` | `./storage` | Local adapter only |
| `S3_BUCKET` | — | Required when `STORAGE_DRIVER=s3`; S3 bucket naming rules |
| `S3_REGION` | `us-east-1` | |
| `S3_ENDPOINT` | — | `http(s)` URL of a self-hosted store (dev: `http://localhost:8333`); unset = AWS itself |
| `S3_FORCE_PATH_STYLE` | `false` | `true` for self-hosted stores (`host/bucket/key`) |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | — | Both or neither. Neither = the SDK's default credential chain (e.g. an IAM role in production). docker compose refuses to start without them |
| `PROFILE_RATE_LIMIT_SELF` | 120 | per user per minute |
| `PROFILE_RATE_LIMIT_FOREIGN` | 60 | per user per minute |

## Steps

| # | Step | Verify |
| --- | --- | --- |
| 0 | Docs: this file, `user_viewing_requirements.md`, the CLAUDE.md exception | — |
| 1 | Migration + entity: `display_name`, `photo_key`, CHECKs | `migration:run`, `\d users`, a bad `UPDATE` is rejected, `migration:revert` |
| 2 | Config `PUBLIC_API_BASE_URL` | `config.validation.spec.ts` |
| 3 | `toSafeProfile(row, baseUrl)` + `findProfileById` / `findPhotoRefById` | `safe-profile.dto.spec.ts`, `users.service.spec.ts` |
| 4 | `GET /users/{userId}` delta + `OwnershipService` → `permission_denied` | unit + `users-profile.e2e-spec.ts` |
| 5 | `StorageAdapter` + `LocalStorageAdapter` + `StorageModule` | `local-storage.adapter.spec.ts` (temp dir) |
| 6 | `GET /users/{userId}/photo` | controller spec + `users-photo.e2e-spec.ts` |
| 7 | Per-user rate limit (`ProfileThrottleGuard`) | e2e with lowered limits |
| 8 | Audit lines, OpenAPI. Storage readiness **skipped**: photos are not needed by every request, so a storage outage must not take an instance (or, with one shared bucket, every instance) out of rotation; the per-request 503 + `storage.unavailable` log cover it | `openapi.e2e-spec.ts`, log assertions |
| 9 | e2e matrix + coverage ≥ 80% | `npm run test:e2e && npm run test:cov` |
| 10 | *(optional)* S3 adapter + SeaweedFS in docker compose + `STORAGE_DRIVER` | the shared contract (`storage-adapter.contract.ts`) against both drivers: `local-storage.adapter.spec.ts` and `storage-s3.e2e-spec.ts` |

## Test matrix (Step 9)

- Own profile → 200 with exactly 7 keys.
- Someone else's profile: with `read_any` → 200; without it → 403.
- No `users@read` → 403.
- A made-up id without `read_any` → the same 403 as an existing id.
- Both permissions, missing user → 404.
- Bad format → 400.
- All 5 *target* statuses are visible; `photoUrl` is null for `deleting`/`deleted`.
- Non-active *callers* → 401 (already covered in `access-token.e2e-spec.ts`).
- Photo: 200 + headers; 404 when there is no key or the status is `deleting`; 503 when a key has no object.
- 429: the self and foreign limits are counted separately.

## Out of scope

- `PATCH /users/{id}`, the photo upload (`PUT`/`DELETE /users/{id}/photo`), display-name normalization on write,
  `storage_cleanup_jobs` — profile editing.
- `DELETE /users/{id}`, the deletion worker, anonymization — deletion.
- `GET /admin/users` — listing.
