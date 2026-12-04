/** Mentor's auth doc "Сроки": access lives 15 minutes. Also the access cookie's Max-Age. */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

/** Refresh lives 30 days, counted again from every rotation. Also the refresh cookie's Max-Age. */
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Allowed clock difference between servers when checking `exp` / `nbf` (plan A6). */
export const JWT_CLOCK_TOLERANCE_SECONDS = 30;

/** The only accepted algorithm. Never taken from the token header (RFC 8725 §3.1). */
export const JWT_ALGORITHM = 'HS256';

export const ACCESS_TOKEN_COOKIE = 'access_token';
export const REFRESH_TOKEN_COOKIE = 'refresh_token';
