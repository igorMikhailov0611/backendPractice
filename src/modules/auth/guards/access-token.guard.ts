import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';

import { ApiException } from '@/core/http/api-exception';
import { UserStatus } from '@/modules/users/entities/user.entity';
import { UsersService } from '@/modules/users/users.service';

import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { ACCESS_TOKEN_COOKIE } from '../token.constants';
import {
  TokenRejectedError,
  TokenRejectionCategory,
  TokenService,
} from '../token.service';
import '../types/authenticated-user';

/** Every reason a protected request can be refused. Logged, never sent to the client. */
export type AccessRejectionCategory =
  | 'missing'
  | TokenRejectionCategory
  | 'user_inactive';

/**
 * Global guard, spec §1 stages 1–2 (plan A6): JWT from the `access_token` cookie → the user
 * exists and is `active`. Default-deny: every route goes through it unless marked @Public().
 *
 * Registered as APP_GUARD in AuthModule, after ThrottlerModule's guard, so a flood of bad
 * tokens is rate-limited before any JWT or DB work.
 */
@Injectable()
export class AccessTokenGuard implements CanActivate {
  private readonly logger = new Logger(AccessTokenGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly users: UsersService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Method-level metadata wins over class-level: a @Public() controller could still have
    // one protected method later, and vice versa.
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    request.user = { userId: await this.authenticate(request) };
    return true;
  }

  /**
   * Returns the id of the user this request belongs to, or ends the request with
   * `this.reject(request, category)`.
   *
   * Contract:
   * - the token comes ONLY from `request.cookies[ACCESS_TOKEN_COOKIE]`
   *   (never the Authorization header or the body: security rules);
   * - `this.tokens.verify(token, 'access')` returns the user id or throws `TokenRejectedError`;
   * - `this.users.findStatusById(id)` returns `{ id, status }` or null;
   * - a database failure must NOT become a 401: let it propagate, the global filter turns
   *   a connection error into 503.
   */
  private async authenticate(request: FastifyRequest): Promise<string> {
    try {
      const token = request.cookies[ACCESS_TOKEN_COOKIE];

      if (!token) {
        this.reject(request, 'missing');
      }

      const userId = await this.tokens.verify(token, 'access');

      const user = await this.users.findStatusById(userId);
      if (!user || user.status !== UserStatus.Active) {
        this.reject(request, 'user_inactive');
      }

      return user.id;
    } catch (err) {
      if (err instanceof TokenRejectedError) {
        this.reject(request, err.category);
      }
      throw err;
    }
  }

  /**
   * One response for every reason (spec §1): the client can't tell an expired token from a
   * blocked account. The reason goes to the log with the request id, never the token itself.
   */
  private reject(
    request: FastifyRequest,
    category: AccessRejectionCategory,
  ): never {
    this.logger.warn(
      `access.rejected category=${category} requestId=${request.id}`,
    );
    throw new ApiException(
      HttpStatus.UNAUTHORIZED,
      'invalid_session',
      'Authentication required',
    );
  }
}
