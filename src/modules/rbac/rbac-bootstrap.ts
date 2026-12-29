/**
 * The RBAC initial load (rbac doc 1.1, plan B "Bootstrap"), pure part: WHAT is seeded and
 * WHETHER the load runs. No Nest, no TypeORM: RbacBootstrapService does the I/O.
 */
import { UserStatus } from '@/modules/users/entities/user.entity';

/** permission → its actions. Only `rbac` and `users`: `transformations` is seeded by its own module (TransformationPermissionSeeder). */
export const SEED_PERMISSIONS: Readonly<Record<string, readonly string[]>> = {
  rbac: ['manage'],
  users: [
    'read',
    'read_any',
    'update',
    'update_any',
    'delete',
    'delete_any',
    'list',
  ],
};

/** `'all'` = an `all_actions` grant (every current AND future action, rbac doc 1.3.4). */
export type SeedGrant = 'all' | readonly string[];

export const ADMIN_ROLE = 'admin';
export const USER_ROLE = 'user';

/** role → (permission → grant). */
export const SEED_ROLES: Readonly<
  Record<string, Readonly<Record<string, SeedGrant>>>
> = {
  [USER_ROLE]: { users: ['read', 'update', 'delete'] },
  [ADMIN_ROLE]: { rbac: 'all', users: 'all' },
};

/** Why the load did not run. Logged as `rbac.bootstrap_skipped reason=<…>`. */
export type BootstrapSkipReason =
  | 'already_initialized'
  | 'not_configured'
  | 'admin_user_not_found'
  | 'admin_user_inactive';

export type BootstrapDecision =
  | { run: true }
  | { run: false; reason: BootstrapSkipReason };

export interface BootstrapState {
  /** `roles` AND `permissions` are both empty (read under the policy row lock). */
  rbacEmpty: boolean;
  /** `RBAC_BOOTSTRAP_ADMIN_USER_ID`, '' when unset. */
  adminUserId: string;
  /** That user's status, or null when no such user exists (or adminUserId is ''). */
  adminUserStatus: UserStatus | null;
}

/**
 * Decides whether the initial load runs now.
 *
 * Consequences to weigh:
 * - running it is irreversible: once the tables are non-empty it never runs again,
 *   and later changes need an rbac@manage holder through /admin/rbac/*;
 * - skipping is safe: the empty policy denies everything, and the next start tries again;
 * - the admin invariant (plan, gaps table) counts only ACTIVE holders of rbac@manage.
 */
export function decideBootstrap(state: BootstrapState): BootstrapDecision {
  const { rbacEmpty, adminUserId, adminUserStatus } = state;

  if (!rbacEmpty) {
    return { run: false, reason: 'already_initialized' };
  }

  if (!adminUserId) {
    return { run: false, reason: 'not_configured' };
  }

  if (adminUserStatus === null) {
    return { run: false, reason: 'admin_user_not_found' };
  }

  if (adminUserStatus !== UserStatus.Active) {
    return { run: false, reason: 'admin_user_inactive' };
  }

  return { run: true };
}
