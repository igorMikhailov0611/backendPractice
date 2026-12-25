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

**Decided with the developer (log hardening, step B10):** doc 1.5's "no identifiers" also covers the shared guard
lines on deletion routes (`rbac.denied`, `ownership.denied`), and it is extended to the login audit for an account
under deletion (no `userId`, no `emailHash`). The admin audit lines of other features (`users.read`, `users.update`,
`users.photo.*`, RBAC admin audit) keep `targetUserId` for a `deleting` target: their own docs require it.

## Where we depart from the spec

- **`Idempotency-Key`**
  - spec: optional, server generates
  - decision: **required**, 32 lowercase hex, becomes `jobId`
- **202 body**
  - spec: `{jobId, status: "deleting"}`
  - decision: `{jobId, status: queued|running|succeeded|failed, statusUrl}`
- **Self deletion**
  - spec: one `DELETE`
  - decision: email challenge + confirm; `DELETE` on the own id → 403 `self_confirmation_required`
- **Erasers**
  - spec: avatar, personal data, purge
  - decision: a registry of module erasers (`eraseUserData(userId, jobId)`), then ONE final anonymization transaction
- **Roles**
  - spec: —
  - decision: `user_roles` deleted in the acceptance tx (+ RBAC version bump); last active `rbac@manage` holder → 409
- **HMAC key**
  - spec: `LOGIN_CHALLENGE_HMAC_KEY`
  - decision: separate `DELETION_CHALLENGE_HMAC_KEY`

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

- `POST /users/{id}/deletion-challenge`: `users@delete` → 202 challenge (safe fields)
- `POST /users/{id}/deletion-challenge/resend`: `users@delete` → 202 challenge
- `POST /users/{id}/deletion-confirm`: `@ReceiptHeader('Idempotency-Key')` → 202 `{jobId, status, statusUrl}`
- `DELETE /users/{id}`: `users@delete` → 202 `{jobId, status, statusUrl}`
- `GET /users/{id}/deletion-status`: `@ReceiptHeader('Deletion-Receipt')` + `users@delete` fallback → 200
  `{jobId, status, createdAt, updatedAt, finishedAt}`

### `POST /users/{id}/deletion-challenge`

- Self only (403).
- Lock user → challenge → job; a job exists → 409, no mail.
- 60 s pause → 429; otherwise replace the live challenge + insert a new one.
- Mail after commit; SMTP failure → 503 with safe fields.
- 5 messages per user per hour.

### `POST /users/{id}/deletion-challenge/resend`

- Body: `challengeId`.
- Reason map: 400 / 429 / 409 `job_exists`.

### `POST /users/{id}/deletion-confirm`

- The header is always present → the global chain is skipped.
- Handler, before any access check:
  - validate the key + body;
  - a job with this id → same user: 202 with the current status; other user: 409.
- Else run **`ProtectedChain`** (new auth service: token → active user → CSRF decision →
  `rbac.authorize(users@delete)`, same codes and logs as the guards) + the Self check.
- Then one tx: `PolicyWriter.lock()` → user → challenge:
  - challenge decision: 400 / 429; `job_exists` → 202 with the existing job;
  - user not active → consume `user_inactive`, 401;
  - existing job under another key → consume `job_exists`, 202.
- Acceptance, same tx:
  - insert the job (`queued`, tombstone `deleted.<32hex>@example.invalid`);
  - `status = deleting`, delete `user_roles`, `bumpVersion()`, `assertAdminRemains()` (409);
  - consume this challenge `confirmed` + login / email-change challenges `user_inactive`.
- Commit → clear cookies via [auth-cookies.service.ts](../src/modules/auth/auth-cookies.service.ts) → 202.

### `DELETE /users/{id}`

- `Idempotency-Key` required (400).
- Own id → 403 `self_confirmation_required`.
- `assertOwnerOrAny(delete_any)` before any lookup.
- Key already on another target → 409.
- Tx: policy lock → user (404) → existing job:
  - return it;
  - `failed` → requeue (attempts 0, due now, clear lease / error).
- `deleting | deleted` without a job → 503 + `deletion.consistency_violation`.
- Else: invariant check, create the job, `deleting`, drop roles, bump, consume every challenge (registration
  `consumed_at`; login / email-change / deletion `user_inactive`).

### `GET /users/{id}/deletion-status`

- Header present → find the job by receipt; `job.user_id === userId`, else 404 (same as unknown).
- No header → normal chain:
  - own id → 403;
  - `delete_any` via ownership;
  - 404 for an unknown target / job.
- 60 requests per IP per minute.

## Eraser contract & worker

- `src/modules/users/deletion/user-data-eraser.ts`: abstract `UserDataEraser { name; erase(userId, jobId) }` →
  `{ result: 'succeeded' | 'retryable_failure' | 'permanent_failure', code }`; multi-provider token `USER_DATA_ERASERS`.
- `ProfilePhotoEraser` (users module): reads `photo_key`, `storage.delete` → `deleted \| not_found` = succeeded,
  `unavailable` = retryable.
- `LoginFailuresEraser` (users module, step B10): reads the user's **current** email (still the original: erasers run
  before the finalize tx) and deletes `login_failures WHERE email_hash = HMAC(email)` for every IP; zero rows and no
  user row are both succeeded; a DB error throws → the worker's `safeErase` retries (`eraser_error`). Lives in the users
  module because AuthModule imports UsersModule (cycle otherwise). The hash comes from
  [audit-email-hash.ts](../src/modules/auth/audit-email-hash.ts), shared with `LoginFailures`, so both compute the
  same value.
- `REQUIRED_ERASERS = ['profile_photo', 'login_failures']`; the `USER_DATA_ERASERS` factory injects them in that order.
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

Step B10 (log hardening, decided with the developer):

- [ownership.service.ts](../src/modules/rbac/ownership.service.ts): optional `omitActorFromLog` on `OwnershipCheck`;
  the deletion controller passes it, so `ownership.denied` has no `actorUserId`. Default unchanged elsewhere.
- [permission.guard.ts](../src/modules/rbac/guards/permission.guard.ts): reads the new class / handler decorator
  [`@OmitActorFromLogs()`](../src/modules/rbac/decorators/omit-actor-from-logs.decorator.ts) via `Reflector` and passes
  `PermissionLogOptions` to `assertPermission`; `rbac.denied` / `rbac.admitted` then have no `actorUserId`.
  `ProtectedChain.run()` / `authorize()` take the same option explicitly (no execution context to read metadata from);
  `deletion-confirm` passes it.
- [user.entity.ts](../src/modules/users/entities/user.entity.ts): `isUnderDeletion(status)` (`deleting \| deleted`),
  also used by `user-roles.service.ts` for its 409.
- [login.service.ts](../src/modules/auth/login.service.ts): for an account under deletion `login.failed` is
  `reason=… status=…` only (no `userId`, no `emailHash`); the lock race logs the **locked** status
  (`createAttemptLocked` returns it); the blocked branch looks the user up **after** the limiter decided and drops
  `emailHash` from `login.rate_limited` for such an account or when the lookup fails. 429 and "no Argon2" unchanged.
- [login-confirmation.service.ts](../src/modules/auth/login-confirmation.service.ts): the outcome carries the locked
  `userStatus`; `login_challenge.*` lines drop `userId` for an account under deletion (helper
  [log-user-id.ts](../src/modules/auth/log-user-id.ts)).
- [deletion.service.ts](../src/modules/users/deletion/deletion.service.ts): `findOneByOrFail` replaced by `reloadJob()`
  (`findOneBy` + `deletion.consistency_violation stage=reload_job` + 503): TypeORM's `EntityNotFoundError` puts the
  `jobId` in its message, and the exception filter logs a 500's stack.

## Config

| Key                             | Default      | Notes                      |
| ------------------------------- | ------------ | -------------------------- |
| `DELETION_CONFIRMATION_METHOD`  | `otp`        | `otp` \| `magic_link`      |
| `DELETION_CHALLENGE_HMAC_KEY`   | — (required) | ≥ 32 bytes, distinct       |
| `DELETION_WORKER_LEASE_SECONDS` | 300          |                            |
| `DELETION_CHALLENGE_RATE_LIMIT` | 5            | messages per user per hour |
| `DELETION_STATUS_RATE_LIMIT`    | 60           | per IP per minute          |

Readiness: every name in `REQUIRED_ERASERS` is registered (`profile_photo`, `login_failures`), else
`deletion_erasers` is down. While not ready (step B11):

- a new acceptance or an admin requeue → 503 `service_unavailable` + `deletion.erasers_not_ready` (doc 1.4). The
  check runs inside the acceptance tx, so it rolls back the consumed challenge: the user stays `active` and can retry
  with the same code and key. Repeats and existing jobs are still answered;
- the worker claims nothing (`deletion_worker.not_ready`): a job never finalizes with an eraser missing.

## Audit (doc 1.5)

`deletion_challenge.{created,resent,wrong_code,expired,consumed}`,
`deletion.{accepted mode=self|admin,repeat,key_conflict,deleting,deleted,consistency_violation}`,
`deletion_job.{claimed,retry,failed,requeued,succeeded}`: **no identifiers at all** (no jobId, actor, target, email, IP).

Also id-free on deletion routes: `rbac.denied`, `ownership.denied`, `access.rejected`, `csrf.rejected`,
`rate_limit.exceeded`, `smtp.failed flow=deletion`, storage lines. Login lines for an account under deletion: see
step B10 above. Erasers log nothing.

Guarded by the e2e "doc 1.5: no log line of a full Self + Admin flow carries an identifier or a secret": it captures
every Nest `Logger` line through challenge → resend → wrong code → confirm → repeat → refusals → login attempts while
`deleting` up to 429 → admin accept / repeat → worker retry / `failed` / requeue / success → status, and fails on any
id, email, token, key, challengeId, OTP, tombstone, photo key, email hash or IP; it also requires the expected events,
so an empty capture cannot pass.

Not erased: log lines written before acceptance; `login_failures` rows of an email the user had before an email
change.

## Steps

- **B1** Migration + entities; nullable hash + CHECK; login null-hash guard
  - verify: migration run / revert; login specs
- **B2** Config + eraser contract + `ProfilePhotoEraser`
  - verify: unit
- **B3** Deletion challenge initiate / resend
  - verify: e2e
- **B4** `ProtectedChain` (extracted from the guards, which delegate to it)
  - verify: existing access / csrf e2e green + unit
- **B5** Self confirm (repeat first, invariant, cookies cleared)
  - verify: e2e: lost-202 retry, last admin → 409, then 401 on the next request
- **B6** Admin `DELETE` (self 403, requeue `failed`, consistency 503)
  - verify: e2e
- **B7** Status endpoint, both branches
  - verify: e2e: receipt mismatch 404, admin on own id 403
- **B8** `DeletionWorker` + finalize
  - verify: unit tick with an eraser failing ×5 → `failed`; e2e: re-register the old email after `deleted` → new id, no roles
- **B9** `user_roles` guard, OpenAPI, audit, coverage
  - verify: e2e + `test:cov`
- **B10** Log hardening + `LoginFailuresEraser` (see "Changes to existing code")
  - verify: unit + e2e: full-flow log check, eraser (all IPs gone)
- **B11** Eraser readiness 503 + worker guard (see "Config"); missing scenario tests
  - verify: unit + e2e: 503 with rollback then 202, worker waits; refresh after acceptance → 401 (scenario 1.2.3);
    per-IP status limit → 429 in its own app (`users-deletion-status-limit.e2e-spec.ts`, limit set by a first import)

## Out of scope

- Transformation erasers (Part 2 registers its own before accepting files).
- Revocation beyond the per-request status check.
