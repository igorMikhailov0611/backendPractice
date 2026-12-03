import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { FastifyReply } from 'fastify';

import { isDatabaseUnavailable } from '@/core/database/postgres-errors';

import { ApiException, ErrorCode } from './api-exception';

export interface ErrorBody {
  statusCode: number;
  code: ErrorCode;
  message: string;
  details?: string[];
  retryAfterSeconds?: number;
}

/** What is actually sent: the fixed shape plus an ApiException's `extra` fields. */
type SentErrorBody = ErrorBody & Record<string, unknown>;

const DEFAULT_CODES: Partial<Record<number, ErrorCode>> = {
  [HttpStatus.BAD_REQUEST]: 'bad_request',
  [HttpStatus.UNAUTHORIZED]: 'invalid_session',
  [HttpStatus.FORBIDDEN]: 'permission_denied',
  [HttpStatus.NOT_FOUND]: 'not_found',
  [HttpStatus.CONFLICT]: 'conflict',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'payload_too_large',
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE]: 'unsupported_media_type',
  [HttpStatus.TOO_MANY_REQUESTS]: 'rate_limit_exceeded',
  [HttpStatus.SERVICE_UNAVAILABLE]: 'service_unavailable',
  [HttpStatus.GATEWAY_TIMEOUT]: 'gateway_timeout',
};

/**
 * Turns every thrown error into the spec error shape `{ statusCode, code, message }`.
 * 5xx messages are always generic (spec §1 "Error Masking") — details go to the log only.
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    const body = this.toBody(exception);

    // RFC 9110 §10.2.3: delay-seconds form. Clients/proxies honour it without knowing our JSON.
    if (body.retryAfterSeconds !== undefined) {
      void reply.header('Retry-After', String(body.retryAfterSeconds));
    }

    void reply.status(body.statusCode).send(body);
  }

  private toBody(exception: unknown): SentErrorBody {
    if (exception instanceof ApiException) {
      const base: SentErrorBody = {
        statusCode: exception.getStatus(),
        code: exception.code,
        message: exception.message,
        ...(exception.details && { details: exception.details }),
        ...(exception.retryAfterSeconds !== undefined && {
          retryAfterSeconds: exception.retryAfterSeconds,
        }),
      };

      return { ...exception.extra, ...base };
    }

    if (exception instanceof HttpException) {
      const statusCode = exception.getStatus();

      if (statusCode < 500) {
        return {
          statusCode,
          code: DEFAULT_CODES[statusCode] ?? 'bad_request',
          message: exception.message,
        };
      }
    }

    // A searchable audit event (mentor 1.5 "недоступность базы"), then the stack for debugging.
    if (isDatabaseUnavailable(exception)) {
      this.logger.error('db.unavailable');
    }
    this.logger.error(
      exception instanceof Error ? exception.stack : String(exception),
    );

    const statusCode = this.serverErrorStatus(exception);

    return {
      statusCode,
      code: DEFAULT_CODES[statusCode] ?? 'internal_error',
      message: 'Internal server error',
    };
  }

  private serverErrorStatus(exception: unknown): number {
    if (exception instanceof HttpException) {
      return exception.getStatus();
    }

    // DB unreachable is a dependency outage (retryable 503), not a bug in our code (500).
    // Constraint violations etc. are not matched and stay 500 unless a service handles them.
    if (isDatabaseUnavailable(exception)) {
      return HttpStatus.SERVICE_UNAVAILABLE;
    }

    return HttpStatus.INTERNAL_SERVER_ERROR;
  }
}
