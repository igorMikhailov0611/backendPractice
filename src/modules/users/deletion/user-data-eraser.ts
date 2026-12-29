/**
 * The module cleanup contract (deletion doc 1.3.5, plan "Eraser contract & worker").
 *
 * Every module that stores user data registers one eraser BEFORE it accepts such data. The worker calls
 * them in order with only `userId` and `deletionJobId`; each one idempotently deletes what its module
 * owns and answers with a result + a safe machine code (never an external error message).
 *
 * - `succeeded`:         the data is gone, or was already gone. A repeated call answers this again;
 * - `retryable_failure`: a dependency failed (storage down…); the worker retries in a minute;
 * - `permanent_failure`: retrying cannot help; the job becomes `failed` and an admin must act.
 */
export type EraseOutcome =
  | 'succeeded'
  | 'retryable_failure'
  | 'permanent_failure';

export interface EraseResult {
  result: EraseOutcome;
  /** `^[a-z][a-z0-9_]{0,63}$`, stored in `deletion_jobs.last_error_code` on failure. */
  code: string;
}

/**
 * An abstract class rather than an interface so it exists at runtime (a DI-friendly base type).
 * `name` is a stable identifier, checked by readiness (`REQUIRED_ERASERS`) and used in logs.
 */
export abstract class UserDataEraser {
  abstract readonly name: string;
  abstract erase(userId: string, deletionJobId: string): Promise<EraseResult>;
}

/**
 * DI token for the ordered eraser list. Nest has no `multi: true` providers, so the list is built by a
 * factory in UsersModule.
 */
export const USER_DATA_ERASERS = Symbol('USER_DATA_ERASERS');

/**
 * Erasers that MUST be registered, one per kind of user data (deletion doc 1.6: readiness fails
 * otherwise):
 * - `profile_photo`:  the users module's photo object in storage;
 * - `login_failures`: the auth module's failed-login rows (email hash + IP) for the account's email;
 * - `transformations`: the transformations module's saved files and history rows.
 * The `users` row itself is anonymized by the worker's final transaction, and the challenges are
 * deleted there too: neither needs an eraser.
 */
export const REQUIRED_ERASERS: readonly string[] = [
  'profile_photo',
  'login_failures',
  'transformations',
];
