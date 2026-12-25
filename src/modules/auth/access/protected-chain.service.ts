import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { parseTrustedOrigins } from '@/core/config/config.validation';
import { isDatabaseUnavailable } from '@/core/database/postgres-errors';
import { ApiException } from '@/core/http/api-exception';
import type { PermissionPair } from '@/modules/rbac/decorators/require-permission.decorator';
import {
  assertPermission,
  type PermissionLogOptions,
} from '@/modules/rbac/guards/permission.guard';
import { RbacService } from '@/modules/rbac/rbac.service';
import { UserStatus } from '@/modules/users/entities/user.entity';

import { decideCsrf } from '../csrf-decision';
import { ACCESS_TOKEN_COOKIE } from '../token.constants';
import {
  TokenRejectedError,
  type TokenRejectionCategory,
  TokenService,
} from '../token.service';
import '../types/authenticated-user';
import { UserStatusReader } from './user-status-reader';

/** Every reason a protected request can be refused. Logged, never sent to the client. */
export type AccessRejectionCategory =
  | 'missing'
  | TokenRejectionCategory
  | 'user_inactive';

/**
 * The protected chain (spec §1 stages 1–4), as one service (deletion plan B4):
 *   `authenticate`  JWT from the cookie → user exists and is `active`   (401 / 503)
 *   `checkCsrf`     Origin allowlist + `X-CSRF-Protection` on mutations  (403 csrf_rejected)
 *   `authorize`     `permission@action` on the current RBAC snapshot      (403 / 503)
 *
 * The global guards (AccessTokenGuard, CsrfGuard) delegate here, and so does a receipt route's
 * handler that must run the chain ITSELF after its own early branch: `deletion-confirm` answers an
 * idempotent repeat before authentication, and runs `run()` only for a new acceptance. One
 * implementation, so both paths give the same codes and write the same log lines.
 *
 * The loggers keep the guards' names: a search for `AccessTokenGuard access.rejected` finds every
 * refusal, whichever path produced it.
 */
@Injectable()
export class ProtectedChain {
  private readonly accessLogger = new Logger('AccessTokenGuard');
  private readonly csrfLogger = new Logger('CsrfGuard');
  private readonly permissionLogger = new Logger('PermissionGuard');
  private readonly trustedOrigins: ReadonlySet<string>;

  constructor(
    private readonly tokens: TokenService,
    private readonly statuses: UserStatusReader,
    private readonly rbac: RbacService,
    config: ConfigService,
  ) {
    // The same parser main.ts uses for CORS, so the two lists can never disagree.
    this.trustedOrigins = new Set(
      parseTrustedOrigins(config.get('TRUSTED_ORIGINS')),
    );
  }

  /**
   * The whole chain for a handler that runs it itself: access → CSRF → RBAC, in the guards' order.
   * Sets `request.user` like AccessTokenGuard would, and returns the actor id.
   */
  async run(
    request: FastifyRequest,
    required: PermissionPair,
    op: string,
    log: PermissionLogOptions = {},
  ): Promise<string> {
    const userId = await this.authenticate(request);
    request.user = { userId };
    this.checkCsrf(request);
    await this.authorize(userId, required, op, log);
    return userId;
  }

  /**
   * Returns the id of the user this request belongs to, or throws 401 `invalid_session`.
   * - the token comes ONLY from the `access_token` cookie (never a header or the body);
   * - a database outage is 503 `authorization_unavailable`, never a 401 (authorization doc 1.3.1);
   * - any other unexpected error propagates (→ 500).
   */
  async authenticate(request: FastifyRequest): Promise<string> {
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

  /** Spec §1 stage 3. Throws 403 `csrf_rejected`; returns normally when the request may go on. */
  checkCsrf(request: FastifyRequest): void {
    const decision = decideCsrf({
      method: request.method,
      origin: singleHeader(request.headers.origin),
      // A browser always sets Host to the server it talks to; a page can't forge it.
      ownOrigin: `${request.protocol}://${request.host}`,
      csrfHeader: singleHeader(request.headers['x-csrf-protection']),
      trustedOrigins: this.trustedOrigins,
    });
    if (decision.allow) return;

    // The Origin value is not logged: ids and categories only.
    this.csrfLogger.warn(`csrf.rejected reason=${decision.reason}`);
    throw new ApiException(
      HttpStatus.FORBIDDEN,
      'csrf_rejected',
      'Cross-site request rejected',
    );
  }

  /**
   * Spec §1 stage 4: the same check and log lines as PermissionGuard. There is no execution context
   * here to read `@OmitActorFromLogs` from, so the caller passes `log` itself.
   */
  authorize(
    userId: string,
    required: PermissionPair,
    op: string,
    log: PermissionLogOptions = {},
  ): Promise<void> {
    return assertPermission(
      this.rbac,
      this.permissionLogger,
      userId,
      op,
      required,
      log,
    );
  }

  /** The status lookup, with "DB unreachable" turned into a 503 instead of a 401 or a 500. */
  private async loadUser(userId: string) {
    try {
      return await this.statuses.findStatusById(userId);
    } catch (err) {
      if (!isDatabaseUnavailable(err)) throw err;
      this.accessLogger.error('access.unavailable dependency=users');
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'authorization_unavailable',
        'Authorization is temporarily unavailable',
      );
    }
  }

  /**
   * One response for every reason (spec §1): the client can't tell an expired token from a
   * blocked account. The reason goes to the log, never the token itself.
   */
  private reject(category: AccessRejectionCategory): never {
    this.accessLogger.warn(`access.rejected category=${category}`);
    throw new ApiException(
      HttpStatus.UNAUTHORIZED,
      'invalid_session',
      'Authentication required',
    );
  }
}

/** A header sent twice arrives as an array: ambiguous, so it counts as absent. */
function singleHeader(
  value: string | string[] | undefined,
): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
