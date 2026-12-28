/**
 * Postgres error codes: https://www.postgresql.org/docs/current/errcodes-appendix.html
 * TypeORM wraps driver errors in QueryFailedError; the original pg error (with `code`) is `driverError`.
 */
export const PG_UNIQUE_VIOLATION = '23505';

/**
 * True when `error` is a Postgres unique-constraint violation, e.g. two parallel
 * registrations with the same email where both passed the `findByEmail` check.
 */
export function isUniqueViolation(error: unknown): boolean {
  if (error instanceof Error && 'driverError' in error) {
    const { driverError } = error as { driverError?: { code?: string } };

    if (error instanceof Error && driverError?.code === PG_UNIQUE_VIOLATION) {
      return true;
    }
  }

  return false;
}

/** 57014 query_canceled: raised when `statement_timeout` stops a query (or a cancel request). */
export const PG_QUERY_CANCELED = '57014';

/**
 * True when Postgres cancelled the query, e.g. `SET LOCAL statement_timeout` ran out
 * (listing doc 1.3.1: "a timeout of 2 seconds … the response is 503").
 */
export function isQueryCanceled(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { driverError?: { code?: unknown } }).driverError?.code ===
      PG_QUERY_CANCELED
  );
}

/** Node socket errors: Postgres is down, unreachable or the connection dropped mid-query. */
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
]);

/**
 * Postgres SQLSTATEs meaning "the server can't serve you right now", not "your query is wrong":
 * 57P01 admin_shutdown, 57P02 crash_shutdown, 57P03 cannot_connect_now, 53300 too_many_connections.
 * The whole class 08 (connection_exception) is checked by prefix below.
 */
const PG_UNAVAILABLE_CODES = new Set(['57P01', '57P02', '57P03', '53300']);

/** `pg` pool/client errors that carry no `code`, only a message. Brittle by nature, so keep the list short. */
const PG_UNAVAILABLE_MESSAGES = [
  'Connection terminated unexpectedly',
  'timeout exceeded when trying to connect',
];

const codeOf = (value: unknown): string | undefined => {
  const code = (value as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
};

const isUnavailableCode = (code: string | undefined): boolean =>
  code !== undefined &&
  (NETWORK_ERROR_CODES.has(code) ||
    PG_UNAVAILABLE_CODES.has(code) ||
    code.startsWith('08'));

/**
 * True when the database can't be reached (→ 503 service_unavailable), as opposed to a query
 * the database rejected (constraint violation, syntax error, … → stays 500 or is handled by the caller).
 *
 * Shapes covered:
 * - a raw socket error from pg's pool (TypeORM rethrows connect failures unwrapped);
 * - Node ≥ 20 dual-stack connect: an AggregateError whose `.errors` hold the per-address failures;
 * - a QueryFailedError whose `driverError` carries a connection-class SQLSTATE.
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  if (
    isUnavailableCode(codeOf(error)) ||
    isUnavailableCode(codeOf((error as { driverError?: unknown }).driverError))
  ) {
    return true;
  }

  if (error instanceof AggregateError) {
    return error.errors.some((inner) => isDatabaseUnavailable(inner));
  }

  return PG_UNAVAILABLE_MESSAGES.some((text) => error.message.includes(text));
}
