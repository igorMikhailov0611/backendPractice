import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ApiException } from '@/core/http/api-exception';
import '@/modules/auth/types/authenticated-user';

import { RbacService } from '../rbac.service';
import '../types/route-access';

/**
 * Last global guard (plan A3, B steps 5–7): RouteDeclaration → AccessToken → Csrf → **Permission**.
 * By the time it runs, the user is authenticated and active, so its only answers are
 * "go on", 403 `permission_denied`, or 503 `authorization_unavailable` (from RbacService).
 *
 * The response never says which pair was missing, which roles the user has, or the policy version:
 * those go to the audit log only.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  private readonly logger = new Logger(PermissionGuard.name);

  constructor(private readonly rbac: RbacService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const access = request.routeAccess;

    if (access?.skipAccessCheck === true) return true;

    // Both are set by the guards before this one. Missing means the chain is mis-wired
    // (e.g. a guard was reordered): fail closed with 503, never let the handler run.
    const userId = request.user?.userId;
    if (!access || !userId) {
      this.logger.error(
        'rbac.unavailable dependency=route_configuration reason=guard_chain',
      );
      throw unavailable();
    }

    const op = `${context.getClass().name}.${context.getHandler().name}`;

    // Receipt route, header absent, no fallback pair: nothing could ever grant it → default-deny.
    // Checked BEFORE RBAC: no policy lookup for a request that cannot pass anyway.
    if (!access.required) {
      return this.deny(userId, op, null, null, null);
    }

    // The pair the ROUTE declared at startup, never a constant and never anything from the client.
    const { permission, action } = access.required;
    const { allowed, version } = await this.rbac.authorize(
      userId,
      permission,
      action,
    );

    if (!allowed) {
      return this.deny(userId, op, permission, action, version);
    }

    // Plan A7: only the critical operations (the RBAC admin API) are audited on success.
    // Keyed on the declared permission, not the URL, so renaming a route can't drop the audit.
    if (permission === 'rbac') {
      this.logger.log(
        `rbac.admitted actorUserId=${userId} op=${op} permission=${permission} action=${action} version=${version}`,
      );
    }
    return true;
  }

  /** 403 + the audit line (plan A7). `version` is null when no policy lookup was made. */
  private deny(
    userId: string,
    op: string,
    permission: string | null,
    action: string | null,
    version: number | null,
  ): never {
    this.logger.warn(
      `rbac.denied actorUserId=${userId} op=${op} permission=${permission ?? '-'} action=${action ?? '-'} version=${version ?? '-'}`,
    );
    throw new ApiException(
      HttpStatus.FORBIDDEN,
      'permission_denied',
      'Permission denied',
    );
  }
}

const unavailable = (): ApiException =>
  new ApiException(
    HttpStatus.SERVICE_UNAVAILABLE,
    'authorization_unavailable',
    'Authorization is temporarily unavailable',
  );
