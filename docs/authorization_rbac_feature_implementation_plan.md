# Authorization + RBAC Feature — Implementation Plan

## Context

Third feature of the project. Authentication can already establish *who* sent a request. This feature decides *whether* that user may run the operation:
- Every route declares how it is protected.
- Permissions come from a versioned RBAC policy that is read from normalized tables and cached in memory.
- 401, 403 and 503 are kept strictly apart.
- Admins manage the policy through `/admin/rbac/*`.
- A bootstrap seeds the first policy.
- New active users get the `user` role.
- An ownership check runs after RBAC.

**Source of truth.** For authorization and RBAC, the mentor's
[authorization_requirements.md](authorization_requirements.md) ("2.1.2 Authorization") and
[rbac_requirements.md](rbac_requirements.md) ("2.1.3 RBAC") are the source of truth. Where they disagree with
[technical_specification.md](technical_specification.md), the mentor's docs win. The spec still covers what they leave open: the error `code` values and response shape from §1, the table schemas and FK behaviour from §3, and the `*_any` ownership rule from §1 stage 5.

**Sections implemented:**
- Authorization doc §1.1–1.6 and the theory sections.
- RBAC doc §1.1–1.6 and "Model".
- Spec §1:
  - "Unified Security Chain" stages 1–5,
  - the error table,
  - "Default-Deny".
- Spec §3 "Role-Based Access Control (RBAC) Module".

> Authorization 1.3.1: "On any access error, return **401 invalid_session**. Do not call RBAC, read the resource, or call the handler."
> "If the user database is unavailable, return **503**, not **401**."
> Authorization 1.3.2: "`public=true` together with a pair or a receipt, and the absence of any declaration, clear readiness. If a request still reaches the process, it receives **503 authorization_unavailable**."
> Authorization 1.3.4: "A user without the general permission receives **403 permission_denied** regardless of whether the identifier exists."
> RBAC 1.1: "The initial load runs once, and only for an empty RBAC configuration … A repeated run does not reassign roles."
> RBAC 1.3.4: "A missing or empty `actions` means every current and future action of that permission."
> RBAC 1.3.6: "If the change is committed but the new snapshot fails to load for a while … return **503** to protected operations until a successful reload."

## Where we depart from the spec (mentor's docs win)

| Topic | technical_specification.md | This plan |
|---|---|---|
| Seed catalog | `rbac`, `users`, `transformations`; admin gets all three | `rbac` and `users` only. The Transformations feature adds its own permission later |
| Route with no declaration | "bootstrap failure **or** 503" | The app starts with readiness `false`. The route returns **503 `authorization_unavailable`** and the handler never runs |
| Users DB down during the access check | 503 `service_unavailable` (what the code does today) | **503 `authorization_unavailable`** |

**Gaps in the spec, decided here (developer confirmed):**

| Gap | Decision |
|---|---|
| Permission for `GET /admin/rbac/*` | `rbac@manage`, the same as the writes |
| "Users holding `rbac@manage`" in the admin invariant | **Active** users with a role whose grant on `rbac` has `all_actions`, or explicitly lists `manage` |
| When `version` is bumped | Every write to any RBAC table, including `user_roles` at registration and at bootstrap |
| Permission `name` format | The same regex as a role name, `^[a-z][a-z0-9._-]{0,63}$`, which also applies to actions |
| Bootstrap when `RBAC_BOOTSTRAP_ADMIN_USER_ID` is unset or that user is missing | Skip it, log `rbac.bootstrap_skipped`, keep the tables empty (an empty policy denies everything), and try again on the next start |
| A protected route to exercise ownership | A minimal `GET /users/{id}` (`users@read`, plus `users@read_any` for someone else's id) |

## A. Adapting to this codebase

### A1. Reuse what authentication already built

- `AccessTokenGuard` + `TokenService.verify` (`src/modules/auth/guards/access-token.guard.ts`, `src/modules/auth/token.service.ts`). Spec stages 1–2 (the JWT and the user status) are already implemented. The guard already logs `access.rejected category=<missing|malformed|signature|expired|claims|token_use|user_inactive>`, which is the exact list that authorization doc 1.5 asks for.
- `CsrfGuard` + `decideCsrf` (`src/modules/auth/guards/csrf.guard.ts`) already returns 403 `csrf_rejected`. It only gets a new place in the guard order.
- `@Public()` (`src/modules/auth/decorators/public.decorator.ts`) and `@CurrentUser()` give `request.user = { userId }`. Roles are never read from the JWT.
- `ApiException` + `ERROR_CODES` (`src/core/http/api-exception.ts`) already contain `permission_denied`, `ownership_denied` and `authorization_unavailable`. No new codes are needed.
- `isDatabaseUnavailable` and `isUniqueViolation` (`src/core/database/postgres-errors.ts`).
- `UsersService.findStatusById` / `findById` (`src/modules/users/users.service.ts`).
- `@Transactional()` from `typeorm-transactional`. Repositories join the caller's transaction automatically.
- The e2e helpers `createE2eApp({ controllers })`, `resetDatabase` and `overrideConfig` (`test/e2e/app.ts`). Probe controllers are useful for testing declarations.

### A2. New module `src/modules/rbac/`

```
rbac/
├── rbac.module.ts
├── entities/            role, permission, permission-action, grant, grant-action, user-role, rbac-policy-state
├── decorators/          require-permission.decorator.ts  (@RequirePermission('users', 'read'))
│                        receipt-header.decorator.ts      (@ReceiptHeader('Deletion-Receipt')): supported, unused for now
├── route-declarations.ts           pure validateDeclaration(meta)             (Learn by Doing #1)
├── route-declarations.service.ts   startup scan with DiscoveryService + MetadataScanner
├── guards/route-declaration.guard.ts
├── guards/permission.guard.ts
├── policy-snapshot.ts              snapshot types + pure isAllowed(...)       (Learn by Doing #2)
├── policy-loader.service.ts        one full graph read + integrity check → new immutable snapshot
├── rbac.service.ts                 authorize() / ensureAllowed(): version check, single-flight reload, fail closed
├── policy-writer.service.ts        bumpVersion() + assertAdminRemains()       (Learn by Doing #3)
├── rbac-bootstrap.service.ts       OnApplicationBootstrap
├── role-assignment.service.ts      assignDefaultRole(userId), used by registration
└── admin/                          roles / permissions / grants / user-roles controllers, services and DTOs
```

`AuthModule` imports `RbacModule`. There is no cycle: RBAC depends only on `UsersModule`.

### A3. Guards and the request pipeline

Every guard is registered in the `APP_GUARD` list in `auth.module.ts`, so the order is visible in one place:

```
LoggingThrottlerGuard → RouteDeclarationGuard → AccessTokenGuard → CsrfGuard → PermissionGuard → handler
                         (503 undeclared)        (401 / 503 users)  (403 csrf)  (503 rbac / 403)  (*_any, 404, ownership)
```

- `RouteDeclarationGuard` looks up the handler in the registry built at startup:
  - no declaration, or an invalid one → 503 `authorization_unavailable`, plus a log line `rbac.unavailable dependency=route_configuration`;
  - public, or a declared receipt whose header is present → it marks the request as "skip access and RBAC".
- `AccessTokenGuard` reads that mark (instead of reading `@Public()` directly). When it loads the user, a DB-unavailable error becomes 503 `authorization_unavailable`, logged as `access.unavailable dependency=users`.
- `PermissionGuard` calls `RbacService.authorize(userId, permission, action)`.

### A4. Config

| Key | Joi | Default | Notes |
|---|---|---|---|
| `RBAC_BOOTSTRAP_ADMIN_USER_ID` | `uuid` optional, allow `''` | `''` | Read only by the bootstrap. Added to `config.types.ts`, `config.validation.ts` and `.env.example` |

### A5. Database

There is one migration, generated with `npm run migration:generate` and then checked by hand.

| Table | Columns | Keys / FKs |
|---|---|---|
| `roles` | `id uuid`, `name varchar(64)`, `description varchar(500) null`, `created_at`, `updated_at` | `UQ` name, `CHK_roles_name_normalized` |
| `permissions` | same as `roles` | `UQ` name, `CHK_permissions_name_normalized` |
| `permission_actions` | `id uuid`, `permission_id`, `name varchar(64)` | FK → permissions CASCADE, `UQ (permission_id, name)` |
| `grants` | `id uuid`, `role_id`, `permission_id`, `all_actions bool default false`, timestamps | FKs CASCADE, `UQ (role_id, permission_id)`, `IDX_grants_permission_id` |
| `grant_actions` | `grant_id`, `permission_action_id` | PK of both columns. FK grant CASCADE, FK action **RESTRICT**, `IDX_grant_actions_permission_action_id` |
| `user_roles` | `user_id`, `role_id` | PK of both columns. FK user CASCADE, FK role **RESTRICT**, `IDX_user_roles_role_id` |
| `rbac_policy_state` | `id int`, `version bigint`, `updated_at` | `CHK_rbac_policy_state_singleton (id = 1)`. The migration inserts the row `(1, 0)` |

- Deleting a role or permission that is still in use is checked in the service and returns 409 before any FK fires. The RESTRICT FKs are a second line of defence.
- `bigint` comes back from `pg` as a string. Convert it in one place, the snapshot loader, with `Number(...)`. That is safe because the version stays far below 2^53.

### A6. Readiness

- `GET /health` stays the liveness check, unchanged.
- New `GET /health/ready`: `@Public()` with a minimal body. It runs three checks:
  - a DB ping,
  - `snapshotLoaded`,
  - `routeDeclarationsValid`.

  If any check fails, it returns 503. The checks are Terminus custom indicators in `src/core/health/`.

### A7. Audit (authorization 1.5, RBAC 1.5)

Events use the existing `Logger` `domain.event key=value` style, and the request id is added automatically:

- `access.unavailable dependency=users`
- `rbac.unavailable dependency=rbac_version|rbac_snapshot|route_configuration`
- `rbac.denied actorUserId= op=Class.handler permission= action= version=`
- `rbac.admitted actorUserId= op= permission= action= version=`, for `/admin/rbac/*` only (the "critical operations")
- `ownership.denied actorUserId= op=`
- `rbac.snapshot_reloaded version=` / `rbac.snapshot_failed`
- `rbac.admin op=create|replace|delete entity=role|permission|grant|user_roles id= version= result=`
- `route.declaration_invalid handler= reason=`
- `rbac.bootstrap_done version=` / `rbac.bootstrap_skipped reason=`

Never logged: tokens, cookies, `description`, full request bodies, role lists, or snapshot contents.

## B. Decided behaviour

### Protected request → handler | 401 | 403 | 503

1. Declaration missing or invalid → **503 `authorization_unavailable`**. Public, or a receipt header that is present → skip to the handler.
2. Access JWT from the `access_token` cookie. Any failure → **401 `invalid_session`**.
3. Load `id, status` by `sub`. DB down → **503**. Missing or not `active` → **401**.
4. A state-changing request from another origin without a trusted `Origin` and `X-CSRF-Protection: 1` → **403 `csrf_rejected`**.
5. `SELECT version FROM rbac_policy_state`. Failure → **503**.
6. The version differs from the snapshot's → full reload (single-flight) and an atomic swap. If the reload fails, the snapshot is dropped and the response is **503**.
7. `isAllowed` returns false → **403 `permission_denied`**.
8. Handler: `*_any` check (→ 403), resource lookup (→ 404), owner check (→ 403 `ownership_denied`).

The response never contains roles, the required pair, the version or the user status.

### `isAllowed(snapshot, userId, permission, action)`

Default deny. It returns true only if:
- at least one of the user's roles has a grant on `permission`, and
- that grant either has `all_actions` (and `action` exists in the permission's current action set) or explicitly lists `action`.

Roles combine as a union. Unknown users, permissions and actions, and users with no roles, are all denied.

### Bootstrap (`OnApplicationBootstrap`)

It runs only when `roles` and `permissions` are both empty.
- Variable unset, or the user is not found → `rbac.bootstrap_skipped`.
- Otherwise, in one transaction:
  1. seed `rbac:{manage}` and `users:{read, read_any, update, update_any, delete, delete_any, list}`;
  2. create role `user` with an explicit grant on `users`: `read, update, delete`;
  3. create role `admin` with an `all_actions` grant on `rbac` and an `all_actions` grant on `users`;
  4. assign `admin` to the bootstrap user and `user` to every active user without a role;
  5. bump `version`.

After the bootstrap step, the initial snapshot load runs. Readiness depends on it.

### Default `user` role

- `registerActive()` (confirmation OFF) becomes `@Transactional()`: insert the user, then `assignDefaultRole`.
- `confirmLocked()` (confirmation ON) calls `assignDefaultRole` right after `users.activate`, in the same transaction.
- `assignDefaultRole`:
  - does nothing if role `user` doesn't exist yet (the bootstrap was skipped; it will assign the role later);
  - otherwise `INSERT … ON CONFLICT DO NOTHING`, then `bumpVersion()`.

### `GET /users/{id}` → 200 | 400 | 401 | 403 | 404 | 503

1. Declared with `@RequirePermission('users', 'read')`.
2. `id` ≠ actor and no `users@read_any` → **403 `ownership_denied`**.
3. `ParseUUIDPipe` → **400**.
4. User not found → **404 `not_found`**.
5. Returns the 7-field `SafeProfileDto`. `displayName` and `photoUrl` are `null` until the Users feature adds those columns.

### Admin endpoints (`/admin/rbac/*`, all `rbac@manage`)

| Endpoint | Success | Errors |
|---|---|---|
| `GET /roles` · `POST /roles` · `PUT /roles/{id}` · `DELETE /roles/{id}` | 200 · 201 · 200 · 204 | 400, 404, 409 (name taken; role has grants or users) |
| `GET/POST /permissions`, `PUT/DELETE /permissions/{id}` | 200 · 201 · 200 · 204 | 400 (duplicate action, 0 or more than 64 actions), 404, 409 (name taken; an explicit grant uses a removed action; permission has grants; admin invariant) |
| `GET/POST /grants`, `PUT/DELETE /grants/{id}` | 200 · 201 · 200 · 204 | 400 (action not in the permission, duplicate), 404 (role or permission), 409 (pair exists; admin invariant) |
| `GET/PUT /users/{userId}/roles` | 200 `{ userId, roleIds }` | 400, 404 (user or role), 409 (admin invariant) |

Every write runs in one `@Transactional()` in this order:
1. `bumpVersion()` comes first. Its row lock makes all policy writes run one after another, which prevents two admins from each removing "the other" admin at the same time.
2. Validate: 404 or 400.
3. Write. A unique violation becomes 409.
4. `assertAdminRemains()`: 409 rolls everything back, including the version.
5. Commit.

Input rules:
- Names are trimmed, lowercased and must match `^[a-z][a-z0-9._-]{0,63}$`.
- `description` is trimmed, at most 500 characters, and `''` is stored as `null`.
- A grant with `actions` missing or empty is returned as `{ allActions: true, actions: [] }`.

## C. Steps

Each step: explain the concept → code → `npm run build` + tests → manual check. The developer commits.

### Step 0 — Docs
- Save the mentor docs as `docs/authorization_requirements.md` and `docs/rbac_requirements.md`.
- Write this plan.
- Add the "Exception — authorization & RBAC" paragraph to `.claude/CLAUDE.md`.

### Step 1 — RBAC entities + migration
- The 7 entities and one migration, including the `rbac_policy_state` seed row.
- Verify: `npm run migration:run`, then `\d grants`, `\d user_roles` and `SELECT * FROM rbac_policy_state;`. Then run `migration:revert` and `migration:run` again.

### Step 2 — Route declarations **(Learn by Doing #1)**
- `@RequirePermission`, `@ReceiptHeader`, the pure `validateDeclaration`, `RouteDeclarationsService` (startup scan) and `RouteDeclarationGuard`.
- Verify:
  - unit tests for every combination;
  - an e2e probe controller with no decorator → 503 `authorization_unavailable`;
  - the existing public routes still work.

### Step 3 — Policy snapshot **(Learn by Doing #2)**
- `PolicyLoader`, `isAllowed` and `RbacService.authorize` (version check, single-flight reload, atomic swap, fail closed).
- Verify with unit tests:
  - union of roles;
  - `all_actions`;
  - explicit actions;
  - an unknown action;
  - a user with no roles;
  - reload failure → 503, with the old snapshot not used;
  - concurrent calls → only one load.

### Step 4 — Wiring the chain
- `PermissionGuard`, the guard order in `auth.module.ts`, and the `AccessTokenGuard` change (skip mark + 503 on users DB).
- Verify with e2e probes:
  - no cookie on a route the user isn't allowed → **401**, not 403;
  - an allowed user → 200;
  - a user without the permission → 403 `permission_denied`;
  - a blocked user → 401;
  - DB unavailable (mocked) → 503 `authorization_unavailable`.

### Step 5 — Bootstrap + `RBAC_BOOTSTRAP_ADMIN_USER_ID`
- Verify:
  1. Start with the variable unset → `rbac.bootstrap_skipped`.
  2. Register a user, set the variable, restart → `SELECT * FROM user_roles` shows `admin` for that user.
  3. Restart again → nothing changes.

### Step 6 — Default `user` role on activation
- Verify with e2e:
  - registering with confirmation OFF → `user_roles` contains `user`;
  - with confirmation ON → no role while `pending`, `user` after confirm.

### Step 7 — Policy write infrastructure **(Learn by Doing #3)**
- `PolicyWriter.bumpVersion` + `assertAdminRemains`.
- Verify:
  - unit tests;
  - an e2e test where a write that breaks the invariant rolls back both the data and `version`.

### Step 8 — `/admin/rbac/roles` CRUD
- Verify:
  - admin → 200/201/204;
  - a plain user → 403;
  - a duplicate name → 409;
  - deleting a role that is in use → 409.

### Step 9 — `/admin/rbac/permissions` CRUD
- Verify:
  - removing an action held by an explicit grant → 409;
  - removing an action held only by an `all_actions` grant → 200;
  - a duplicate action → 400.

### Step 10 — `/admin/rbac/grants` CRUD
- Verify:
  - the `allActions` shape;
  - a duplicate pair → 409;
  - deleting admin's `rbac` grant → 409.

### Step 11 — `/admin/rbac/users/{userId}/roles`
- Verify:
  - after the change, the **same JWT** gets a different answer on the next request;
  - removing the last admin → 409;
  - `roleIds: []` → that user gets 403 everywhere.

### Step 12 — `GET /users/{id}` + `SafeProfileDto`
- Verify:
  - own profile → 200;
  - someone else's profile without `read_any` → 403 `ownership_denied`;
  - an admin with a made-up id → 404;
  - a user with no roles and a made-up id → 403, not 404.

### Step 13 — `GET /health/ready`
- Verify:
  - ready → 200;
  - snapshot load mocked to fail → 503;
  - a probe controller with no declaration → 503.

### Step 14 — Swagger, audit review, e2e + coverage
- Swagger: cookie security only on protected operations, with 401/403/503 documented.
- `resetDatabase` truncates the RBAC tables and bumps `version` while keeping the singleton row. A new `seedRbac(app, adminId)` helper.
- Coverage of at least 80%.

## Learn-by-Doing points

1. `validateDeclaration(meta)`: which combinations of public, pair and receipt are valid, and what a valid pair name looks like.
2. `isAllowed(snapshot, userId, permission, action)`: union of roles, `all_actions` combined with "the action exists", and default deny.
3. The SQL condition in `assertAdminRemains()`: "at least one **active** user still holds `rbac@manage`", joining `user_roles`, `grants`, `grant_actions` and `permission_actions`.

## Out of scope (mention, don't build)

- Client single-flight refresh (authorization 1.3.3). There is no frontend in this repo. It is documented here, and it belongs in the future client.
- The `Deletion-Receipt` flow. The decorator and the guard branch exist, but no route uses them until the Users deletion feature.
- The `transformations` permission and its actions.
- The rest of the Users feature: `PATCH`/`DELETE /users/{id}`, `GET /admin/users` (`users@list`), and the `displayName`/`photoUrl` columns.
- Cross-process push of snapshot changes. The per-request version read already keeps several processes consistent.

## Verification (end-to-end)

```bash
docker compose up -d
npm run build && npm run lint
npm test -- --coverage        # ≥ 80% lines/statements
npm run test:e2e
```

Manual flow (HTTPie or curl, with one cookie jar per user):

1. Register user A. Set `RBAC_BOOTSTRAP_ADMIN_USER_ID=<A.id>` in `.env` and restart. The log shows `rbac.bootstrap_done`.
2. Register user B. B gets `user` automatically. Log in as A and as B.
3. B:
   - `GET /users/<B>` → 200;
   - `GET /users/<A>` → 403 `ownership_denied`;
   - `GET /admin/rbac/roles` → 403 `permission_denied`.
4. A: `PUT /admin/rbac/users/<B>/roles` with `{ "roleIds": ["<admin id>", "<user id>"] }` → 200.
5. B, with the **same cookie** (no new login): `GET /admin/rbac/roles` → 200. This shows that roles are not in the JWT.
6. A: `PUT /admin/rbac/users/<A>/roles` with `[]` while B is also an admin → 200. B then removes B's own admin role → 409.
7. `SELECT version FROM rbac_policy_state;` grows after every change.
8. `docker compose stop postgres`, then call a protected route → 503 `authorization_unavailable`.
