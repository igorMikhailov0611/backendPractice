# Backend Practice — Auth, Users, RBAC & File Transformation Service

NestJS 11 + Fastify + TypeORM + PostgreSQL monolith. The full product requirements live in
[docs/technical_specification.md](../docs/technical_specification.md) — it is the source of truth for
behaviour, status codes, error codes, table schemas and limits. Read the relevant section before
implementing any feature, and quote the section you are implementing in your plan.

**Exception — registration:** for `POST /auth/register`, `/register/confirm` and `/register/resend` the mentor's
[docs/registration_requirements.md](../docs/registration_requirements.md) wins over the spec wherever they disagree
(explicit 409, `{id, email, status}` responses, keep `pending` on SMTP failure, resend by `email`, magic-link token
without an id). The reconciled decisions are in [docs/registration_feature_implementation_plan.md](../docs/registration_feature_implementation_plan.md).

**Exception — authentication:** for `POST /auth/login`, `/login/confirm`, `/login/resend`, `/auth/refresh`, `/auth/logout`
and the global access check, the mentor's [docs/authentication_requirements.md](../docs/authentication_requirements.md)
wins over the spec (503 with `attemptId` on SMTP failure, `attemptId.secret` magic link, `consumed_reason`, resend by
`attemptId`, `SameSite=None` for cross-site). The reconciled decisions are in
[docs/authentication_feature_implementation_plan.md](../docs/authentication_feature_implementation_plan.md).

**Exception — authorization & RBAC:** for the route declarations (public / `permission@action` / receipt), the
permission guard, ownership checks, the RBAC tables, the policy snapshot, the bootstrap and `/admin/rbac/*`, the mentor's
[docs/authorization_requirements.md](../docs/authorization_requirements.md) and
[docs/rbac_requirements.md](../docs/rbac_requirements.md) win over the spec (seed only `rbac` + `users`, undeclared route
→ readiness false + 503 `authorization_unavailable`, users-DB failure in the access check → 503
`authorization_unavailable`). The reconciled decisions are in
[docs/authorization_rbac_feature_implementation_plan.md](../docs/authorization_rbac_feature_implementation_plan.md).

**Exception — user viewing:** for `GET /users/{userId}`, `GET /users/{userId}/photo`, the `display_name` / `photo_key`
columns and the photo storage boundary, the mentor's [docs/user_viewing_requirements.md](../docs/user_viewing_requirements.md)
wins over the spec (foreign id without `users@read_any` → 403 `permission_denied`, `userId` = 1–128 `[A-Za-z0-9_-]`
compared without conversion, absolute `photoUrl` from `PUBLIC_API_BASE_URL`, per-user limits 120 self / 60 foreign,
key without object → 503). The reconciled decisions are in
[docs/user_viewing_feature_implementation_plan.md](../docs/user_viewing_feature_implementation_plan.md).

**Exception — user update:** for `PATCH /users/{userId}`, `/users/{userId}/email-change` (+ `/resend`, `/confirm`),
`PUT`/`DELETE /users/{userId}/photo`, `email_change_challenges` and `storage_cleanup_jobs`, the mentor's
[docs/user_update_requirements.md](../docs/user_update_requirements.md) wins over the spec (Self email only via a
challenge, direct email/status need `users@update_any` even for self, `active`↔`blocked` only, blocking keeps an active
`rbac@manage` holder, separate `EMAIL_CHANGE_HMAC_KEY`, re-encoded WebP photo + cleanup jobs). The reconciled decisions
are in [docs/user_update_feature_implementation_plan.md](../docs/user_update_feature_implementation_plan.md).

**Exception — user deletion:** for `/users/{userId}/deletion-challenge` (+ `/resend`), `/deletion-confirm`,
`DELETE /users/{userId}`, `/deletion-status`, `deletion_challenges`, `deletion_jobs`, the erasers and the worker, the
mentor's [docs/user_deletion_requirements.md](../docs/user_deletion_requirements.md) wins over the spec (required
`Idempotency-Key` = `jobId`, Self confirms by email, admin `DELETE` on own id → 403 `self_confirmation_required`,
`Deletion-Receipt` status branch, roles dropped on acceptance, anonymized row kept). The reconciled decisions are in
[docs/user_deletion_feature_implementation_plan.md](../docs/user_deletion_feature_implementation_plan.md).

**Exception — user listing:** for `GET /admin/users` and its indexes, the mentor's
[docs/user_listing_requirements.md](../docs/user_listing_requirements.md) wins over the spec (`searchBy` + literal
prefix instead of substring `search`, server-only `snapshotAt` in a signed `kid`/TTL/`queryTag` cursor, `limit` 1–100,
no `totalCount`). The reconciled decisions are in
[docs/user_listing_feature_implementation_plan.md](../docs/user_listing_feature_implementation_plan.md).

**Exception — file transformations:** for `POST /api/convert`, `POST /api/images/convert`, both `/formats` lists, the
`transformations` table, its permission seed and its eraser, the mentor's
[docs/transformations_common_requirements.md](../docs/transformations_common_requirements.md),
[docs/transformations_text_requirements.md](../docs/transformations_text_requirements.md) and
[docs/transformations_images_requirements.md](../docs/transformations_images_requirements.md) win over the spec
(conversions run in killable child processes, whole documents are loaded only there, temp files live in `TempWorkspace`,
history failure → 503). The reconciled decisions are in
[docs/transformations_feature_implementation_plan.md](../docs/transformations_feature_implementation_plan.md) (Parts A–C).

**Exception — transformation history & saved results:** for `GET /api/transformations/history`, `/history/{itemId}/download`,
their `/admin/users/{userId}/transformations/history` counterparts, `save=true`, the storage columns and the retention, the
mentor's [docs/transformations_history_requirements.md](../docs/transformations_history_requirements.md) and
[docs/transformations_storage_requirements.md](../docs/transformations_storage_requirements.md) win over the spec (separate
admin routes, unsigned cursor that carries its filters, no `snapshotAt`, `pending` rows are the upload queue, a failed copy
is still 200, expired file → 404, history rows deleted after 90 days). The reconciled decisions are in
[docs/transformations_history_storage_feature_implementation_plan.md](../docs/transformations_history_storage_feature_implementation_plan.md),
which replaces Part D of the plan above.

## Who you are working with

The developer is an experienced **frontend** developer learning backend to become fullstack. This is a
training project, so learning matters as much as working code:

- Before writing a non-trivial piece, briefly explain the backend concept behind it (e.g. what a guard,
  interceptor, transaction, migration or index is) — use frontend analogies where they genuinely fit
  (guard ≈ route guard, interceptor ≈ axios interceptor, DTO ≈ typed form schema, module ≈ feature folder with DI).
- Work in small, reviewable steps (one entity / one endpoint / one guard at a time), not whole modules in one go.
- After each step, say how to verify it manually (curl/HTTPie command, SQL query, or test to run).
- Point out *why* a security rule from the spec exists (timing attacks, enumeration, CSRF, XXE…), not just what it is.
- Don't silently "fix" things outside the task — mention them and let the developer decide.
- **Write all the code yourself.** Never leave `TODO(human)` placeholders or "Learn by Doing" requests for the
  developer to fill in, even if the output style asks for them. Learning comes from the explanations, not from
  hand-written gaps.
- **After every step, explain each file you created or changed**, one block per file, in this order:
  1. **Role**: what the file is for and where it sits in the request lifecycle or the startup sequence.
  2. **Walkthrough**: the important functions or blocks, in the order they run. Explain the *why* of non-obvious
     lines (types, decorators, locks, transactions, edge cases), not a line-by-line paraphrase.
  3. **Connections**: who calls it, what it calls, and which step will use it next.
  4. For a changed file: what was there before, what changed, and why.
  Link each file (`[name](path)`). Cover tests as well: list which scenarios each `describe` block proves.

## Commands

```bash
cp .env.example .env          # first run only, then fill in the secrets
docker compose up -d          # local Postgres + Mailpit (reads .env)
npm run start:dev             # dev server with watch
npm run build                 # tsc via nest build — app code only, without the tests
npm run typecheck             # tsc --noEmit — app code and all tests; writes nothing
npm run lint                  # eslint --fix
npm run format                # prettier
npm test                      # unit tests (*.spec.ts under src/)
npx jest path/to/file.spec.ts # single test file
npm run test:e2e              # e2e tests (test/*.e2e-spec.ts)
npm run migration:generate    # diff entities vs DB → new migration (DB must be running)
npm run migration:run | migration:revert | migration:show
```

After changing code, run `npm run build`, `npm run typecheck` and the relevant tests before calling the step done.

## Architecture

```
src/
├── main.ts                 # bootstrap: Fastify adapter, global ValidationPipe, CORS, cookies, compression
├── core/                   # infrastructure, not business logic
│   ├── app/app.module.ts   # root module — register new feature modules here
│   ├── config/             # typed env config (Joi validated at startup)
│   ├── database/           # TypeORM connection + typeorm-transactional
│   ├── health/             # GET /health (terminus)
│   └── throttler/          # @nestjs/throttler config
├── database/
│   ├── data-source.ts      # DataSource for the TypeORM CLI only
│   └── migrations/
└── modules/                # feature modules (auth, users, rbac, transformations, …)
```

Feature module layout (create files only as they are needed):

```
src/modules/<feature>/
├── <feature>.module.ts
├── <feature>.controller.ts
├── <feature>.service.ts
├── entities/<name>.entity.ts
├── dto/<action>-<name>.dto.ts
├── guards/ | decorators/ | adapters/   # when needed
└── *.spec.ts                           # next to the file under test
```

## Conventions

- **HTTP layer is Fastify, not Express.** Use `FastifyRequest` / `FastifyReply` from `fastify`, Fastify plugins
  via `app.register(...)`, and `reply.setCookie(...)` from `@fastify/cookie`. Never import types from `express`.
- **Imports:** use the `@/` alias for cross-folder imports (`@/core/config/config.service`); relative imports
  only within the same module folder.
- **Config:** never read `process.env` in app code. Add the key to `config.types.ts` + `config.validation.ts`
  (+ `.env.example`), then inject `ConfigService`. Note `ConfigService.get()` returns `string` — convert
  numbers/booleans explicitly (see `database.module.ts`).
- **Validation:** request bodies/params/queries are `class-validator` DTO classes. Joi is used only for env config.
- **Database:** entities are `*.entity.ts` (auto-loaded). Schema changes go through migrations — never
  `synchronize: true`. Use `@Transactional()` from `typeorm-transactional` for multi-write operations.
- **Errors:** responses must follow the spec's error shape with a machine-readable `code`
  (`bad_request`, `invalid_session`, `permission_denied`, `conflict`, …) — see the status table in spec §1.
- **Responses:** users are only ever returned as the 7-field `SafeProfileDto` (spec §4) — except the registration
  endpoints, which return `{ id, email, status }` per the mentor's doc. Never return entities directly.
- **Security defaults from the spec:** endpoints are private by default (`@Public()` opt-out), auth comes from
  HttpOnly cookies only, never log secrets/passwords/tokens, auth failures return generic messages.
- Tests use Jest + `@nestjs/testing`. Unit test services with mocked repositories; e2e for HTTP flows.
