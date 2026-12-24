# User Deletion Feature — Implementation Plan

## Context

Sixth feature. It builds on the update feature: the storage boundary, the background runner, the keyed challenge
hashing, the shared challenge decision and the lock order (see "Shared infrastructure" in
[user_update_feature_implementation_plan.md](user_update_feature_implementation_plan.md)). Deletion stops access at
once (`deleting`), returns **202** with a `jobId` the client already knows, and an idempotent worker erases data and
anonymizes the row (`deleted`).

**Source of truth.** The mentor's [user_deletion_requirements.md](user_deletion_requirements.md) ("3.1.6 Deleting a
user") wins over [technical_specification.md](technical_specification.md) §4 "Two-Phase Asynchronous Account
Deletion". The spec still supplies the error codes (§1).

> Deletion 1.3.2 step 2: "Before a new business operation, check for an idempotent repeat. If this `jobId` already
> belongs to the same user, return it with **202** and do not check the challenge again."
> Deletion 1.3.3 step 3: "If `userId` matches `actorUserId`, return **403 Forbidden** with the code `self_confirmation_required`."

**Decided with the developer:** the idempotent repeat of `deletion-confirm` is doc-faithful. It is answered before
the access check, because the session is already dead once the user is `deleting`.

## Where we depart from the spec

| Topic | Spec §4 | Decision (doc wins) |
| --- | --- | --- |
| `Idempotency-Key` | optional, server generates | **required**, 32 lowercase hex, becomes `jobId` |
| 202 body | `{jobId, status: "deleting"}` | `{jobId, status: queued\|running\|succeeded\|failed, statusUrl}` |
| Self deletion | one `DELETE` | email challenge + confirm; `DELETE` on the own id → 403 `self_confirmation_required` |
| Erasers | avatar, personal data, purge | a registry of module erasers (`eraseUserData(userId, jobId)`), then ONE final anonymization transaction |
| Roles | — | `user_roles` deleted in the acceptance tx (+ RBAC version bump); last active `rbac@manage` holder → 409 |
| HMAC key | `LOGIN_CHALLENGE_HMAC_KEY` | separate `DELETION_CHALLENGE_HMAC_KEY` |

## Schema (migration `CreateDeletionTables`)

- `deletion_challenges`: like `email_change_challenges` without `new_email`; reasons
  `confirmed, replaced, attempts_exhausted, job_exists, user_inactive`; partial unique live row per user.
- `deletion_jobs`: `id char(32)` CHECK `^[0-9a-f]{32}$` (= Idempotency-Key), `user_id UNIQUE → users`, `status` enum
  (`queued, running, succeeded, failed`), `tombstone_email UNIQUE`, `attempts`, `lease_until`, `next_attempt_at`,
  `last_error_code`, timestamps, `finished_at`; index `(status, next_attempt_at, lease_until)`.
- `users.password_hash` → nullable; CHECK
  `password_hash IS NOT NULL OR (status = 'deleted' AND display_name IS NULL AND photo_key IS NULL)`.
  **Knock-on:** `User.passwordHash: string | null`; [login.service.ts](../src/modules/auth/login.service.ts) uses the
  dummy hash when it is null (constant time).

## Endpoints

| Endpoint | Declaration | Key rules |
| --- | --- | --- |
| `POST /users/{id}/deletion-challenge` | `users@delete` | Self only (403). Lock user → challenge → job; job exists → 409, no mail; 60 s pause → 429; replace + insert; mail after commit; SMTP failure → 503 with safe fields. 5 messages/user/hour |
| `POST /users/{id}/deletion-challenge/resend` | `users@delete` | `challengeId`; reason map (400 / 429 / 409 `job_exists`) |
| `POST /users/{id}/deletion-confirm` | `@ReceiptHeader('Idempotency-Key')` | The header is always present → the global chain is skipped. Handler: validate key + body; a job with this id → same user: 202 current status / other user: 409. Else run **`ProtectedChain`** (new auth service: token → active user → CSRF decision → `rbac.authorize(users@delete)`, same codes and logs as the guards) + Self check. Then tx: `PolicyWriter.lock()` → user → challenge; decision (400 / 429; `job_exists` → 202 existing); user not active → `user_inactive`, 401; existing job under another key → consume `job_exists`, 202. Insert job (`queued`, tombstone `deleted.<32hex>@example.invalid`), `status = deleting`, delete `user_roles`, `bumpVersion()`, `assertAdminRemains()` (409), consume this challenge `confirmed` + login / email-change challenges `user_inactive`. Commit → clear cookies via [auth-cookies.service.ts](../src/modules/auth/auth-cookies.service.ts) → 202 `{jobId, status, statusUrl}` |
| `DELETE /users/{id}` | `users@delete` | `Idempotency-Key` required (400). Own id → 403 `self_confirmation_required`. `assertOwnerOrAny(delete_any)` before lookup. Key already on another target → 409. Tx: policy lock → user (404) → existing job: return it; `failed` → requeue (attempts 0, due now, clear lease / error). `deleting\|deleted` without a job → 503 + `deletion.consistency_violation`. Else invariant check, create job, `deleting`, drop roles, bump, consume every challenge (registration `consumed_at`; login / email-change / deletion `user_inactive`) |
| `GET /users/{id}/deletion-status` | `@ReceiptHeader('Deletion-Receipt')` + `users@delete` fallback | Header → find the job by receipt; `job.user_id === userId`, else 404 (same as unknown). No header → normal chain; own id → 403; `delete_any` via ownership; 404 for target / job. 200 `{jobId, status, createdAt, updatedAt, finishedAt}`. 60 / IP / min |

## Eraser contract & worker

- `src/modules/users/deletion/user-data-eraser.ts`: abstract `UserDataEraser { name; erase(userId, jobId) }` →
  `{ result: 'succeeded' | 'retryable_failure' | 'permanent_failure', code }`; multi-provider token `USER_DATA_ERASERS`.
- `ProfilePhotoEraser` (users module): reads `photo_key`, `storage.delete` → `deleted \| not_found` = succeeded,
  `unavailable` = retryable.
- `DeletionWorker.tick()`: atomic claim (`queued` and due, or `running` with an expired lease) → `running`, lease +
  `DELETION_WORKER_LEASE_SECONDS`, attempts + 1 → run the erasers in order → all succeeded → **finalize tx**: policy
  lock → user → job; already `succeeded` / `deleted` → no-op; recheck the photo is gone; delete challenges (4 tables);
  delete leftover `user_roles` (bump only if rows were deleted); anonymize (tombstone email, nulls, `deleted`); job
  `succeeded`. Retryable and attempts < 5 → `queued` +1 min; else `failed` (the user stays `deleting`).

## Changes to existing code (flagged, not silent)

- [user-roles.service.ts](../src/modules/rbac/admin/user-roles.service.ts): assigning roles to a `deleting\|deleted`
  user → 409 (deletion doc "Dependencies").
- [access-token.guard.ts](../src/modules/auth/guards/access-token.guard.ts) and [csrf.guard.ts](../src/modules/auth/guards/csrf.guard.ts):
  their logic moves into `ProtectedChain`, and the guards delegate to it (same behaviour, same logs).
- Receipt routes ([receipt-header.decorator.ts](../src/modules/rbac/decorators/receipt-header.decorator.ts)) get their
  first real uses.

## Config

| Key | Default | Notes |
| --- | --- | --- |
| `DELETION_CONFIRMATION_METHOD` | `otp` | `otp` \| `magic_link` |
| `DELETION_CHALLENGE_HMAC_KEY` | — (required) | ≥ 32 bytes, distinct |
| `DELETION_WORKER_LEASE_SECONDS` | 300 | |
| `DELETION_CHALLENGE_RATE_LIMIT` | 5 | messages per user per hour |
| `DELETION_STATUS_RATE_LIMIT` | 60 | per IP per minute |

Readiness: the eraser registry is not empty for the modules that store user data (only users for now).

## Audit (doc 1.5)

`deletion_challenge.{created,resent,wrong_code,expired,consumed}`,
`deletion.{accepted mode=self|admin,repeat,key_conflict,deleting,deleted,consistency_violation}`,
`deletion_job.{claimed,retry,failed,requeued,succeeded}`: **no identifiers at all** (no jobId, actor, target, email, IP).

## Steps

| # | Step | Verify |
| --- | --- | --- |
| B1 | Migration + entities; nullable hash + CHECK; login null-hash guard | migration run / revert; login specs |
| B2 | Config + eraser contract + `ProfilePhotoEraser` | unit |
| B3 | Deletion challenge initiate / resend | e2e |
| B4 | `ProtectedChain` (extracted from the guards, which delegate to it) | existing access / csrf e2e green + unit |
| B5 | Self confirm (repeat first, invariant, cookies cleared) | e2e: lost-202 retry, last admin → 409, then 401 on the next request |
| B6 | Admin `DELETE` (self 403, requeue `failed`, consistency 503) | e2e |
| B7 | Status endpoint, both branches | e2e: receipt mismatch 404, admin on own id 403 |
| B8 | `DeletionWorker` + finalize | unit tick with an eraser failing ×5 → `failed`; e2e: re-register the old email after `deleted` → new id, no roles |
| B9 | `user_roles` guard, OpenAPI, audit, coverage | e2e + `test:cov` |

## Out of scope

- Transformation erasers (Part 2 registers its own before accepting files).
- Revocation beyond the per-request status check.
