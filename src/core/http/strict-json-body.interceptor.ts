import {
  CallHandler,
  ExecutionContext,
  HttpStatus,
  Injectable,
  NestInterceptor,
  type RawBodyRequest,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { Observable } from 'rxjs';

import { ApiException } from './api-exception';
import { hasDuplicateJsonKey } from './duplicate-json-keys';

/**
 * Body rules JSON.parse can't express (update doc 1.3.1), for `@UseInterceptors` on one route:
 * - the body, when present, is a JSON OBJECT (not `[]`, `"x"`, `42` or `null`);
 * - no object in it repeats a key.
 * Either → 400 `bad_request`, before any pipe or handler.
 *
 * WHY an interceptor: Nest runs guards → interceptors → pipes → handler. A guard is about "may this
 * caller do this?", and a pipe only sees the parsed body, where the duplicate is already gone.
 * An interceptor runs after 401 / 403 `users@update` and before the DTO, and can read the request.
 *
 * Needs `rawBody: true` (main.ts, test/e2e/app.ts): Fastify keeps the JSON bytes next to the parsed body.
 */
@Injectable()
export class StrictJsonBodyInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context
      .switchToHttp()
      .getRequest<RawBodyRequest<FastifyRequest>>();

    // No body at all (no Content-Type): nothing to scan; the handler answers "empty PATCH" with 400.
    if (request.body === undefined) {
      return next.handle();
    }
    if (
      typeof request.body !== 'object' ||
      request.body === null ||
      Array.isArray(request.body)
    ) {
      throw badBody('Request body must be a JSON object');
    }
    // Missing rawBody with a parsed body = a non-JSON parser or a wiring bug: fail closed.
    if (
      !request.rawBody ||
      hasDuplicateJsonKey(request.rawBody.toString('utf8'))
    ) {
      // The key name is not echoed: it is client-chosen text, and the rule is enough to fix the request.
      throw badBody('Request body must not repeat a key');
    }
    return next.handle();
  }
}

const badBody = (message: string): ApiException =>
  new ApiException(HttpStatus.BAD_REQUEST, 'bad_request', message);
