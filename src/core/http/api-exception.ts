import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Machine-readable error codes from spec §1 "Standardized HTTP Status & Error Codes".
 * `internal_error` is ours: the spec has no 500 row, but unexpected crashes still need a code.
 */
export const ERROR_CODES = [
  'bad_request',
  // Listing doc 1.3.2: a damaged, expired, foreign or mismatched `GET /admin/users` cursor. One code, no detail.
  'invalid_cursor',
  'invalid_session',
  'invalid_credentials',
  'permission_denied',
  'ownership_denied',
  'csrf_rejected',
  // Deletion doc 1.3.3 step 3: admin DELETE on the own id; Self deletes only through the challenge.
  'self_confirmation_required',
  'not_found',
  'conflict',
  // Not in the spec: a saved conversion result that existed and was removed after its time (410).
  'gone',
  'payload_too_large',
  'unsupported_media_type',
  'rate_limit_exceeded',
  'authorization_unavailable',
  'service_unavailable',
  'gateway_timeout',
  'internal_error',
] as const;

/** A runtime array + a derived type: the OpenAPI docs can list the values, the compiler still checks them. */
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApiExceptionOptions {
  /** Validation messages, one per failed rule (400 only). */
  details?: string[];
  /**
   * Extra fields merged into the response body — data the client needs to recover,
   * e.g. `attemptId` in the login SMTP 503 (mentor's auth doc). Never put secrets here.
   */
  extra?: Record<string, unknown>;
  /** Sent both as the `retryAfterSeconds` body field and as the standard `Retry-After` header. */
  retryAfterSeconds?: number;
}

/**
 * Throw this from services/controllers when the response needs a specific `code`.
 * Plain Nest exceptions (NotFoundException, ThrottlerException, …) still work —
 * the global filter derives a default code from their status.
 */
export class ApiException extends HttpException {
  readonly details?: string[];
  readonly extra?: Record<string, unknown>;
  readonly retryAfterSeconds?: number;

  constructor(
    status: HttpStatus,
    readonly code: ErrorCode,
    message: string,
    options: ApiExceptionOptions = {},
  ) {
    super({ code, message, details: options.details }, status);
    this.details = options.details;
    this.extra = options.extra;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}
