import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { isDatabaseUnavailable } from '@/core/database/postgres-errors';
import { ApiException } from '@/core/http/api-exception';
import { UserStatus } from '@/modules/users/entities/user.entity';
import { UsersService } from '@/modules/users/users.service';

import { ACCESS_TOKEN_COOKIE } from '../token.constants';
import {
  TokenRejectedError,
  TokenRejectionCategory,
  TokenService,
} from '../token.service';
import '../types/authenticated-user';
import '@/modules/rbac/types/route-access';

/** Every reason a protected request can be refused. Logged, never sent to the client. */
export type AccessRejectionCategory =
  | 'missing'
  | TokenRejectionCategory
  | 'user_inactive';

/**
 * Global guard, spec §1 stages 1–2 (plan A6): JWT from the `access_token` cookie → the user
 * exists and is `active`. Default-deny: it runs unless RouteDeclarationGuard marked the request
 * `skipAccessCheck` (a public route, or a receipt route with its header present).
 *
 * Registered as APP_GUARD in AuthModule, after the throttler and RouteDeclarationGuard
 * (RBAC plan A3), so a flood of bad tokens is rate-limited before any JWT or DB work.
 */
@Injectable()
export class AccessTokenGuard implements CanActivate {
  private readonly logger = new Logger(AccessTokenGuard.name);

  constructor(
    private readonly tokens: TokenService,
    private readonly users: UsersService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();

    // The decision comes from the startup registry (via RouteDeclarationGuard), not from
    // re-reading @Public() here: one source of truth. No mark at all → fail closed, check access.
    if (request.routeAccess?.skipAccessCheck === true) return true;

    request.user = { userId: await this.authenticate(request) };
    return true;
  }

  /**
   * Returns the id of the user this request belongs to, or ends the request with
   * `this.reject(category)`.
   *
   * Contract:
   * - the token comes ONLY from `request.cookies[ACCESS_TOKEN_COOKIE]`
   *   (never the Authorization header or the body: security rules);
   * - `this.tokens.verify(token, 'access')` returns the user id or throws `TokenRejectedError`;
   * - `this.users.findStatusById(id)` returns `{ id, status }` or null;
   * - a database outage must NOT become a 401 (authorization doc 1.3.1): it is
   *   503 `authorization_unavailable`; any other unexpected error propagates (→ 500).
   */
  private async authenticate(request: FastifyRequest): Promise<string> {
    try {
      const token = request.cookies[ACCESS_TOKEN_COOKIE];

      if (!token) {
        this.reject('missing');
      }

      const userId = await this.tokens.verify(token, 'access');

      const user = await this.loadUser(userId);
      if (!user || user.status !== UserStatus.Active) {
        this.reject('user_inactive');
      }

      return user.id;
    } catch (err) {
      if (err instanceof TokenRejectedError) {
        this.reject(err.category);
      }
      throw err;
    }
  }

  /** The status lookup, with "DB unreachable" turned into a 503 instead of a 401 or a 500. */
  private async loadUser(userId: string) {
    try {
      return await this.users.findStatusById(userId);
    } catch (err) {
      if (!isDatabaseUnavailable(err)) throw err;
      this.logger.error('access.unavailable dependency=users');
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'authorization_unavailable',
        'Authorization is temporarily unavailable',
      );
    }
  }

  /**
   * One response for every reason (spec §1): the client can't tell an expired token from a
   * blocked account. The reason goes to the log (AppLogger adds the request id), never the token itself.
   */
  private reject(category: AccessRejectionCategory): never {
    this.logger.warn(`access.rejected category=${category}`);
    throw new ApiException(
      HttpStatus.UNAUTHORIZED,
      'invalid_session',
      'Authentication required',
    );
  }
}
