/**
 * The in-memory RBAC policy (plan A2, RBAC doc "Model"): a read-only, denormalized index built from
 * the normalized tables. It is NOT the source of truth: it can be thrown away and rebuilt at any time,
 * and `version` says which database state it was built from.
 *
 * Pure module: no Nest, no TypeORM. The loader feeds it plain rows; the service calls `isAllowed`.
 */

/** One role's grant on one permission, already joined to action NAMES. */
export interface SnapshotGrant {
  /** `true` → every action the permission has NOW (current and future, RBAC doc 1.3.4). */
  readonly allActions: boolean;
  /** Explicit action names; empty when `allActions` is true. */
  readonly actions: ReadonlySet<string>;
}

export interface PolicySnapshot {
  /** `rbac_policy_state.version` read in the same transaction as the rows below. */
  readonly version: number;
  /** permission name → its current action names, e.g. `users` → {read, read_any, …}. */
  readonly permissionActions: ReadonlyMap<string, ReadonlySet<string>>;
  /** role id → (permission name → grant). A role without grants is simply absent. */
  readonly roleGrants: ReadonlyMap<string, ReadonlyMap<string, SnapshotGrant>>;
  /** user id → role ids. A user without roles is absent (→ denied everywhere). */
  readonly userRoles: ReadonlyMap<string, readonly string[]>;
}

/**
 * Default deny (plan B "isAllowed"). True only if at least one of the user's roles has a grant on
 * `permission` that covers `action`:
 * - `allActions` → covers `action` only if the permission currently HAS that action;
 * - otherwise → `action` must be listed explicitly.
 * Roles combine as a union. Unknown user / permission / action, or no roles → false.
 */
export function isAllowed(
  snapshot: PolicySnapshot,
  userId: string,
  permission: string,
  action: string,
): boolean {
  if (!snapshot.userRoles.has(userId)) return false;
  const roles = snapshot.userRoles.get(userId)!;
  for (const roleId of roles) {
    const grants = snapshot.roleGrants.get(roleId);
    if (!grants) continue;
    const grant = grants.get(permission);
    if (!grant) continue;
    if (grant.allActions) {
      const actions = snapshot.permissionActions.get(permission);
      if (actions?.has(action)) return true;
    } else if (grant.actions.has(action)) return true;
  }

  return false;
}

// ─── Building a snapshot from rows ────────────────────────────────────────────────────────────

/** Raw rows as the loader reads them: ids only, joined here. */
export interface PolicyRows {
  version: number;
  permissions: { id: string; name: string }[];
  permissionActions: { id: string; permissionId: string; name: string }[];
  grants: {
    id: string;
    roleId: string;
    permissionId: string;
    allActions: boolean;
  }[];
  grantActions: { grantId: string; permissionActionId: string }[];
  userRoles: { userId: string; roleId: string }[];
}

/** The rows contradict each other: the snapshot must not be used (→ 503, RBAC doc 1.3.6). */
export class PolicyIntegrityError extends Error {
  constructor(reason: string) {
    super(`RBAC policy integrity check failed: ${reason}`);
    this.name = 'PolicyIntegrityError';
  }
}

/**
 * Joins the rows into a snapshot and checks the relationships first (RBAC doc: "build a new snapshot,
 * check its integrity, and only then replace the old snapshot"). FKs already guarantee most links;
 * what they can NOT guarantee is that a grant's explicit action belongs to the grant's own permission
 * (`grant_actions` has no `permission_id` column to constrain), so that is checked here.
 */
export function buildSnapshot(rows: PolicyRows): PolicySnapshot {
  if (!Number.isSafeInteger(rows.version) || rows.version < 0) {
    throw new PolicyIntegrityError('invalid version');
  }

  const permissionNameById = new Map(
    rows.permissions.map((p) => [p.id, p.name]),
  );

  const permissionActions = new Map<string, Set<string>>();
  for (const name of permissionNameById.values()) {
    permissionActions.set(name, new Set());
  }
  const actionById = new Map<string, { permissionId: string; name: string }>();
  for (const action of rows.permissionActions) {
    const permissionName = permissionNameById.get(action.permissionId);
    if (permissionName === undefined) {
      throw new PolicyIntegrityError('action of an unknown permission');
    }
    permissionActions.get(permissionName)!.add(action.name);
    actionById.set(action.id, action);
  }

  const grantById = new Map<string, PolicyRows['grants'][number]>();
  const explicitActions = new Map<string, Set<string>>();
  for (const grant of rows.grants) {
    if (!permissionNameById.has(grant.permissionId)) {
      throw new PolicyIntegrityError('grant on an unknown permission');
    }
    grantById.set(grant.id, grant);
    explicitActions.set(grant.id, new Set());
  }

  for (const link of rows.grantActions) {
    const grant = grantById.get(link.grantId);
    const action = actionById.get(link.permissionActionId);
    if (!grant || !action) {
      throw new PolicyIntegrityError(
        'grant action with an unknown grant or action',
      );
    }
    if (action.permissionId !== grant.permissionId) {
      throw new PolicyIntegrityError('grant action of another permission');
    }
    explicitActions.get(grant.id)!.add(action.name);
  }

  const roleGrants = new Map<string, Map<string, SnapshotGrant>>();
  for (const grant of rows.grants) {
    const permissionName = permissionNameById.get(grant.permissionId)!;
    const byPermission =
      roleGrants.get(grant.roleId) ?? new Map<string, SnapshotGrant>();
    byPermission.set(permissionName, {
      allActions: grant.allActions,
      // An all_actions grant ignores explicit rows: they would be stale noise.
      actions: grant.allActions ? new Set() : explicitActions.get(grant.id)!,
    });
    roleGrants.set(grant.roleId, byPermission);
  }

  const userRoles = new Map<string, string[]>();
  for (const { userId, roleId } of rows.userRoles) {
    const roles = userRoles.get(userId) ?? [];
    roles.push(roleId);
    userRoles.set(userId, roles);
  }

  return { version: rows.version, permissionActions, roleGrants, userRoles };
}
