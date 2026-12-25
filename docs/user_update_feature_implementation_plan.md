# User Update Feature — Implementation Plan

## Context

Fifth feature of the project, and the first of three that finish the users module (update → deletion → listing).
Viewing shipped the read side: `GET /users/{id}`, `GET /users/{id}/photo`, `toSafeProfile`, the `StorageAdapter`
(read/delete, local + S3) and per-user throttling. This feature adds the write side: profile fields, a confirmed
email change, and photo upload and clearing with reliable cleanup of old objects.

**Source of truth.** The mentor's [user_update_requirements.md](user_update_requirements.md) ("3.1.5 Updating user
data") wins over [technical_specification.md](technical_specification.md) §4 where they disagree. The spec still
supplies the error `code` values (§1) and the 7-field `SafeProfileDto`.

**Sections implemented:** update doc §1.1–1.6 and the theory sections ("Model", "Normal form", "Concepts"); spec §4
`PATCH /users/{userId}` and `PUT`/`DELETE /users/{userId}/photo`.

> Update 1.3.1: "Check the current `users@update` before the target lookup. If `userId` differs from `actorUserId`,
> check `users@update_any` before the target lookup. If the body contains `email` or `status`, check
> `users@update_any`, even for the caller's own target."

**Decided with the developer:** duplicate-JSON-key rejection runs only on `PATCH /users/{id}`. Background jobs run
in-process through `@nestjs/schedule` (see "Shared infrastructure").

## Where we depart from the spec

| Topic | Spec §4 | Decision (doc wins) |
| --- | --- | --- |
| Email change | "re-confirmation challenge flow" on PATCH | Self: separate `email-change` / `resend` / `confirm` endpoints, never via PATCH. Admin with `update_any`: direct email in PATCH |
| PATCH fields | `displayName` | Self: `displayName`. Admin: `displayName`, `email`, `status` (`active`↔`blocked` only) |
| HMAC key | `LOGIN_CHALLENGE_HMAC_KEY` | separate `EMAIL_CHANGE_HMAC_KEY` (≥ 32 B, distinct from every other key) |
| Photo pipeline | MIME check, strip EXIF, resize, WebP | plus signature + full decode, 64–4096 px, non-animated, ≤ 5 MiB in / ≤ 2 MiB out, random 128-bit+ key |

## Shared infrastructure (built here, reused by deletion and listing)

| Piece | Where | Notes |
| --- | --- | --- |
| Keyed challenge hashing | [challenge-secrets.service.ts](../src/modules/auth/challenge-secrets.service.ts) | Extract a pure `ChallengeHasher(key)`; registration/login keep the existing injectable; email change and deletion get their own instance from their own key. No behaviour change for auth |
| Generic challenge decision | new `src/modules/users/challenges/challenge-decision.ts` | Pure, like [confirmation-decision.ts](../src/modules/auth/confirmation-decision.ts): `not_found \| consumed(reason) \| exhausted \| expired \| user_inactive \| mismatch \| match`, plus a consumed-reason → HTTP map (400 / 409 / 429) |
| Lock order | `UsersService` | One order everywhere: `rbac_policy_state` (`PolicyWriter.lock()`) → `users` row → challenge → job. Written down in one place |
| `StorageAdapter.write` + `listOlderThan` | [storage.adapter.ts](../src/core/storage/storage.adapter.ts), local + S3, [storage-adapter.contract.ts](../src/core/storage/storage-adapter.contract.ts) | `write(key, bytes, contentType)` → `written \| unavailable`; `listOlderThan(prefix, cutoff)` → keys. The contract test runs against both drivers |
| Background runner | new `src/core/jobs/` (`@nestjs/schedule`) | `JOBS_ENABLED` (false in e2e); each worker exposes `tick()` so tests drive it deterministically; claims use `FOR UPDATE SKIP LOCKED` |
| CORS headers | [main.ts](../src/main.ts) | add `Idempotency-Key`, `Deletion-Receipt` to `allowedHeaders` (used by deletion) |
| `distinctSecrets` | [config.validation.ts](../src/core/config/config.validation.ts) | append each new key to `DISTINCT_SECRET_KEYS` |
| Per-user throttling | [user-throttle.guard.ts](../src/modules/users/guards/user-throttle.guard.ts) (was `profile-throttle.guard.ts`) | Generalize into `UserThrottleGuard` configured per route by decorator (`bucket`, `limit`, `ttl`); the profile limit becomes one usage |
| Admin invariant | [policy-writer.service.ts](../src/modules/rbac/policy-writer.service.ts) `assertAdminRemains()` | Already counts only `active` holders: reused unchanged by blocking and deletion |

New dependencies: `@fastify/multipart`, `sharp`, `@nestjs/schedule`.

## Schema (migration `CreateUserUpdateTables`)

- `email_change_challenges`: `id uuid`, `user_id → users ON DELETE CASCADE`, `new_email` (normalized CHECK like
  `users`), `method` enum, `secret_hash char(64)` CHECK hex, `last_sent_at NOT NULL`, `attempts 0–5`, `consumed_at`,
  `consumed_reason` enum (`confirmed, replaced, attempts_exhausted, email_conflict, admin_override, user_inactive`),
  `created_at`; CHECK consumed pair; partial unique `(user_id) WHERE consumed_at IS NULL`. Mirrors
  [login-challenge.entity.ts](../src/modules/auth/entities/login-challenge.entity.ts). No `expires_at` (BCNF).
- `storage_cleanup_jobs`: `id`, `object_key UNIQUE`, `reason` enum (`photo_replaced, photo_cleared, orphan_upload`),
  `status` enum (`queued, succeeded, failed`), `attempts`, `next_attempt_at` (set only while `queued`, CHECK),
  `last_error_code`, timestamps; partial index `(next_attempt_at) WHERE status = 'queued'` — holds only the rows
  the worker polls for.

## Request order

```
global:  Throttler(IP) → RouteDeclaration → AccessToken → Csrf → Permission(users@update)
route:   UserThrottleGuard (30 writes/user/hour for PATCH + photo; 5 email messages/user/hour)
pipe:    UserIdParamDto + body DTO (400)
handler: Ownership(update_any if foreign / email / status → 403) → locks → 404 / 409 → write
```

## Endpoints

| Endpoint | Key rules |
| --- | --- |
| `PATCH /users/{id}` | Raw-body duplicate-key check → 400. DTO: 1–3 of `displayName` (string\|null), `email`, `status` (`active\|blocked`); unknown/forbidden fields 400. Foreign id → `OwnershipService.assertOwnerOrAny(update_any)`; `email`/`status` present → `update_any` even for self (403). `status=blocked` → `PolicyWriter.lock()` first. Lock user → 404; target must be `active\|blocked`, else 409. One `UPDATE` of the sent fields inside a NESTED transaction (savepoint); 23505 → 409. A direct email consumes the target's live email challenge as `admin_override`. `→ blocked`: consume login, email-change and deletion challenges as `user_inactive`, then `assertAdminRemains()` (409, everything rolled back). All values equal → 200 with unchanged `updatedAt` |
| `POST /users/{id}/email-change` | Self only (mismatch 403 before lookup). Normalize with the existing `NormalizedEmail` decorator. Current email or taken → 409. Live challenge < 60 s → 429 + remaining. Else consume the old one as `replaced`, insert the new one, commit, then mail `newEmail`. SMTP failure after commit → 503 with `confirmationRequired, method, challengeId, retryAfterSeconds` (login's 503 pattern). 202 body per doc |
| `POST /users/{id}/email-change/resend` | `challengeId`; consumed-reason map (400 / 429 / 409); 60 s pause; new secret + reset attempts in one tx; mail after commit |
| `POST /users/{id}/email-change/confirm` | OTP `{challengeId, code}` xor magic link `{token: challengeId.secret}` (existing `NotTogetherWith`). Lock user → challenge. Decision: 5th wrong OTP → 400 + `attempts_exhausted`, the next → 429; status not active → consume `user_inactive`, 401. Match → `UPDATE email` in a savepoint; 23505 → consume `email_conflict`, commit, 409. 200 SafeProfile |
| `PUT /users/{id}/photo` | `@fastify/multipart` limits: 1 file, 0 fields, 5 MiB (→ 413). Magic bytes (JPEG / PNG / WebP) must agree with the declared MIME (→ 415). `sharp` with `limitInputPixels`, `failOn: 'error'`, reject `pages > 1`, 64–4096 px, `.rotate()` (EXIF), `resize(1024, 1024, {fit: 'inside', withoutEnlargement: true})`, `.webp()` with no metadata, ≤ 2 MiB (→ 400). Key `photos/<32 random bytes hex>.webp`. Write the object first (failure → 503, profile unchanged); then tx: lock user, recheck status, swap `photo_key`, enqueue the old key as `photo_replaced`; if the tx fails, best-effort delete of the new object |
| `DELETE /users/{id}/photo` | 409 for a non-editable status; no key → 204 no-op; else tx `photo_key = null` + job `photo_cleared` → 204 |

## Workers

- `StorageCleanupWorker.tick()`: claim `queued` jobs with `next_attempt_at <= now()` via `SKIP LOCKED`; re-check that
  the key is not in `users.photo_key` (safety); `delete` → `deleted \| not_found` = succeeded; `unavailable` → retry
  +1 min, `failed` after 5.
- `OrphanUploadReconciler.tick()` (hourly): `listOlderThan('photos/', now - 1h)` minus keys in `users.photo_key` and in
  existing jobs → insert `orphan_upload` jobs.

## Config

| Key | Default | Notes |
| --- | --- | --- |
| `EMAIL_CHANGE_METHOD` | `otp` | `otp` \| `magic_link` |
| `EMAIL_CHANGE_HMAC_KEY` | — (required) | ≥ 32 bytes, distinct from every other key |
| `PROFILE_WRITE_RATE_LIMIT` | 30 | per user per hour, PATCH + photo |
| `EMAIL_CHANGE_RATE_LIMIT` | 5 | messages per user per hour |
| `JOBS_ENABLED` | `true` | `false` in e2e |

## Audit (doc 1.5)

`users.update actorUserId targetUserId fields=displayName,status result=…`, `users.status_changed from to`,
`email_change.{created,resent,wrong_code,expired,conflict,confirmed} challengeId method`,
`users.photo.{uploaded,replaced,cleared}`, `storage_cleanup.{queued,retry,succeeded,failed} jobId`.
Never values, emails, object keys or bytes.

## Steps

| # | Step | Verify | Status |
| --- | --- | --- | --- |
| 0 | Docs: this file, the deletion and listing plans, the three requirement docs, CLAUDE.md exceptions | — | ✅ done |
| A1 | Migration + entities (`EmailChangeChallenge`, `StorageCleanupJob`) | `migration:run`, `\d`, bad inserts rejected, `migration:revert` | ✅ done |
| A2 | Config keys + `distinctSecrets` | `config.validation.spec.ts` | ✅ done |
| A3 | `ChallengeHasher` extraction (auth unchanged) + shared challenge decision | existing auth specs green + new decision spec | ✅ done |
| A4 | `PATCH` displayName only (self + foreign), duplicate-key scanner, NFC / control-char validator | unit + `users-update.e2e-spec.ts` | ✅ done |
| A5 | `PATCH` email + status (admin), savepoint 409, `admin_override`, blocking + invariant + challenge consumption | e2e: email race, blocking the last admin → 409 | ✅ done |
| A6 | Email-change initiate + resend + MailService templates | e2e with Mailpit / mocked transport | ✅ done |
| A7 | Email-change confirm (OTP + magic link) | e2e: 5th OTP, conflict, inactive, admin_override | ✅ done |
| A8 | `StorageAdapter.write` / `listOlderThan`, both drivers | contract spec (local + SeaweedFS) | ✅ done |
| A9 | `PUT` / `DELETE` photo + image pipeline | unit on fixture images (EXIF GPS stripped, SVG/GIF → 415, decompression bomb → 400) + e2e | ✅ done |
| A10 | `@nestjs/schedule`, `JOBS_ENABLED`, cleanup worker + orphan reconciler | unit `tick()` with mocked storage | ✅ done |
| A11 | `UserThrottleGuard` limits, OpenAPI, audit lines | e2e with lowered limits, `openapi.e2e-spec.ts` | ✅ done |

### Notes from implementation (A5–A11)

Where the code ended up differing from the text above, and why:

- **PATCH has no savepoint (A5).** Every failure after its `UPDATE` must answer 409 *with no changes*, so rolling back
  the whole transaction is exactly right. Only email-change confirm needs a savepoint: it must still commit
  `email_conflict` after the failed `UPDATE`.
- **The confirm savepoint is plain SQL (A7).** typeorm-transactional 0.5 runs `Propagation.NESTED` like `REQUIRES_NEW`
  (a second connection, no `SAVEPOINT`). That connection waits for the `users` row lock the request already holds: a
  self-deadlock. `EmailChangeService` issues `SAVEPOINT` / `ROLLBACK TO SAVEPOINT` / `RELEASE` itself through
  `Repository.query()`, which runs on the transaction's own connection.
- **`@nestjs/schedule` is 6.x (A10).** 12.x is ESM-only and cannot be loaded by Jest's CommonJS runtime; 6.1.3 supports
  Nest 11.
- **The cleanup worker uses a lease by schedule (A10)**, not a lock held during storage I/O. One statement claims due
  jobs (`FOR UPDATE SKIP LOCKED`), increments `attempts` and sets `next_attempt_at = now() + 1 min`. The delete then runs
  outside any transaction; a crash only means the job is due again a minute later. A job left queued after its 5th run
  is marked `failed` (`attempts_exhausted`). A key still in `users.photo_key` fails as `still_referenced`.
- **Photo request order (A9):** permission → multipart (415 / 413 / 400) → signature + MIME (415) → decode and re-encode
  (400) → 404 → unlocked pre-check (404 / 409) → storage write (503) → locked swap. Every request-only check runs before
  the database, and a missing or non-editable target never costs a storage write.
- **The email-change limit counts requests (A11)**, including ones refused by the 60 s pause, because it is a route
  guard. Counting only delivered messages would mean moving it into the service.
- **CORS** already allows `Idempotency-Key` and `Deletion-Receipt` (shared infrastructure for deletion).

## Out of scope

- `DELETE /users/{id}`, deletion challenges and jobs, the deletion worker: [user_deletion_feature_implementation_plan.md](user_deletion_feature_implementation_plan.md).
- `GET /admin/users`: [user_listing_feature_implementation_plan.md](user_listing_feature_implementation_plan.md).
- Server-side session revocation (a re-activated user's old refresh token can pass again; doc "Status and a stateless JWT").
