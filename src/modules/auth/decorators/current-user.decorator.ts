import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import type { AuthenticatedUser } from '../types/authenticated-user';

/**
 * `@CurrentUser() user: AuthenticatedUser` in a controller method: the user AccessTokenGuard
 * authenticated for this request.
 *
 * On a @Public() route the guard sets nothing. Using this decorator there is a programming
 * mistake, so it throws (→ 500) instead of handing the handler `undefined`: fail closed.
 */
export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthenticatedUser => {
    const request = context.switchToHttp().getRequest<FastifyRequest>();

    if (!request.user) {
      throw new Error(
        '@CurrentUser() used on a route without an authenticated user (is the route @Public()?)',
      );
    }
    return request.user;
  },
);
