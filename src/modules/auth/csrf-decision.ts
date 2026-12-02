/**
 * CSRF decision (spec §1 stage 3 "CSRF Mitigation", mentor's auth doc §1.3.3, plan A6).
 * A pure function: no Nest, no request object, no config. The guard collects the facts,
 * this decides. That keeps every rule unit-testable with plain objects.
 */

/** State-changing methods. GET/HEAD/OPTIONS never change state here (mentor: "GET не выполняет вход, refresh, logout…"). */
export const MUTATING_METHODS: ReadonlySet<string> = new Set([
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);

/** The value the custom header must have, exactly. */
export const CSRF_HEADER_VALUE = '1';

/** Why a request was refused. Logged only; the client always gets 403 `csrf_rejected`. */
export type CsrfRejectionReason = 'untrusted_origin' | 'missing_header';

export type CsrfDecision =
  | { allow: true }
  | { allow: false; reason: CsrfRejectionReason };

export interface CsrfRequestFacts {
  /** Uppercase HTTP method, as Fastify gives it (`request.method`). */
  method: string;
  /** The `Origin` header, or undefined when the client sent none. May be the string `"null"`. */
  origin: string | undefined;
  /** This API's own origin: `${request.protocol}://${request.host}`, e.g. `http://localhost:3000`. */
  ownOrigin: string;
  /** The `X-CSRF-Protection` header, or undefined (also when it was sent more than once). */
  csrfHeader: string | undefined;
  /** Exact origins from `TRUSTED_ORIGINS`. */
  trustedOrigins: ReadonlySet<string>;
}

/**
 * Rules (plan A6), in this order:
 * 1. Not a mutating method → allow.
 * 2. No `Origin` header → allow (not a browser cross-origin request: curl, server-to-server).
 * 3. `Origin` equals `ownOrigin` → allow (same-origin page, the default deployment).
 * 4. `Origin` not in `trustedOrigins` → refuse `untrusted_origin`.
 * 5. `csrfHeader` is not exactly `CSRF_HEADER_VALUE` → refuse `missing_header`.
 * 6. Otherwise allow.
 *
 * All comparisons are exact string equality: no prefix/suffix/case-insensitive matching.
 */
export function decideCsrf(facts: CsrfRequestFacts): CsrfDecision {
  if (!MUTATING_METHODS.has(facts.method)) {
    return { allow: true };
  }
  if (facts.origin === undefined) {
    return { allow: true };
  }
  if (facts.origin === facts.ownOrigin) {
    return { allow: true };
  }
  if (!facts.trustedOrigins.has(facts.origin)) {
    return { allow: false, reason: 'untrusted_origin' };
  }
  if (facts.csrfHeader !== CSRF_HEADER_VALUE) {
    return { allow: false, reason: 'missing_header' };
  }
  return { allow: true };
}
