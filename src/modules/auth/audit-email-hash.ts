import { createHmac } from 'node:crypto';

/**
 * The irreversible email identifier (mentor 1.5): HMAC-SHA256(normalized email, AUDIT_EMAIL_HMAC_KEY)
 * as 64 hex chars. Stored in `login_failures.email_hash` and written to the login audit.
 *
 * A pure function, so the login limiter (LoginFailures) and the deletion eraser
 * (LoginFailuresEraser) compute the SAME value: an eraser that hashed differently would delete nothing.
 */
export const auditEmailHash = (key: string, email: string): string =>
  createHmac('sha256', key).update(email).digest('hex');
