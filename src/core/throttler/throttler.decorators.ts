import { SetMetadata } from '@nestjs/common';

/** Name of the throttler that limits `POST /auth/register` (configured in throttler.module.ts). */
export const REGISTRATION_THROTTLER = 'registration';

export const REGISTRATION_THROTTLE_KEY = 'throttle:registration';

/**
 * Opts a route into the `registration` throttler: REGISTRATION_RATE_LIMIT requests per minute per IP,
 * on top of the global limit.
 *
 * Why not `@Throttle({ registration: { limit } })` directly: decorator arguments are evaluated when
 * the class is loaded, before DI exists, so they can't read ConfigService. The limit lives in the
 * module factory instead, and this decorator only marks which routes it applies to.
 */
export const RegistrationThrottle = () =>
  SetMetadata(REGISTRATION_THROTTLE_KEY, true);

/** Name of the throttler that limits `POST /auth/login` and `POST /auth/refresh`. */
export const AUTH_THROTTLER = 'auth';

export const AUTH_THROTTLE_KEY = 'throttle:auth';

/**
 * Opts a route into the `auth` throttler: AUTH_RATE_LIMIT requests per minute per IP (mentor 1.6).
 * Configurable, not a static 30, because every e2e request comes from 127.0.0.1.
 */
export const AuthThrottle = () => SetMetadata(AUTH_THROTTLE_KEY, true);

/** Name of the throttler that limits `GET /users/{id}/deletion-status`. */
export const DELETION_STATUS_THROTTLER = 'deletion_status';

export const DELETION_STATUS_THROTTLE_KEY = 'throttle:deletion_status';

/**
 * Opts a route into the `deletion_status` throttler: DELETION_STATUS_RATE_LIMIT requests per minute
 * per IP (deletion doc 1.6). Per IP, not per user: the receipt branch has no session, and guessing
 * receipts is exactly what the limit is there to slow down.
 */
export const DeletionStatusThrottle = () =>
  SetMetadata(DELETION_STATUS_THROTTLE_KEY, true);

/** Name of the throttler that limits `GET /admin/users` per IP. */
export const USER_LIST_THROTTLER = 'user_list';

export const USER_LIST_THROTTLE_KEY = 'throttle:user_list';

/**
 * Opts a route into the `user_list` throttler: USER_LIST_RATE_LIMIT_IP requests per minute per IP
 * (listing doc 1.6). The per-actor limit is a separate route guard (`@UserThrottle(USER_LIST_BUCKET)`);
 * whichever is exceeded first answers 429.
 */
export const UserListThrottle = () => SetMetadata(USER_LIST_THROTTLE_KEY, true);
