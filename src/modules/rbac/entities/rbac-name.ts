/**
 * One format for role names, permission names and action names (plan "Gaps": permission `name` format).
 * Lowercase, starts with a letter, at most 64 chars. The DTOs trim + lowercase first; the CHECK
 * constraints built from this pattern are the safety net if some code path forgets.
 *
 * Kept as a SQL string literal fragment (single quotes are not allowed in the pattern, so it is safe
 * to embed in `@Check`).
 */
export const RBAC_NAME_PATTERN = '^[a-z][a-z0-9._-]{0,63}$';

export const RBAC_NAME_MAX_LENGTH = 64;
export const RBAC_DESCRIPTION_MAX_LENGTH = 500;
