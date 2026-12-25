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
import '@/modules/auth/types/authenticated-user';

import { OMIT_ACTOR_FROM_LOGS_KEY } from '../decorators/omit-actor-from-logs.decorator';
import type { PermissionPair } from '../decorators/require-permission.decorator';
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

  constructor(
    private readonly rbac: RbacService,
    private readonly reflector: Reflector,
  ) {}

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
    const log: PermissionLogOptions = {
      omitActorFromLog:
        this.reflector.getAllAndOverride<boolean>(OMIT_ACTOR_FROM_LOGS_KEY, [
          context.getHandler(),
          context.getClass(),
        ]) === true,
    };

    // Receipt route, header absent, no fallback pair: nothing could ever grant it → default-deny.
    // Checked BEFORE RBAC: no policy lookup for a request that cannot pass anyway.
    if (!access.required) {
      denyPermission(this.logger, userId, op, null, null, null, log);
    }

    // The pair the ROUTE declared at startup, never a constant and never anything from the client.
    await assertPermission(
      this.rbac,
      this.logger,
      userId,
      op,
      access.required,
      log,
    );
    return true;
  }
}

/** How the RBAC audit lines are written; the decision never depends on it. */
export interface PermissionLogOptions {
  /** Deletion doc 1.5: leave `actorUserId=` out of the line (see `@OmitActorFromLogs`). */
  omitActorFromLog?: boolean;
}

/**
 * The RBAC step of the protected chain: `permission@action` for `userId`, or 403 `permission_denied`
 * (503 `authorization_unavailable` propagates from RbacService). Shared with ProtectedChain, which runs
 * the same chain inside a receipt route's handler (deletion plan B4), so both give the same answer
 * and write the same `rbac.denied` / `rbac.admitted` lines.
 */
export async function assertPermission(
  rbac: RbacService,
  logger: Logger,
  userId: string,
  op: string,
  required: PermissionPair,
  log: PermissionLogOptions = {},
): Promise<void> {
  const { permission, action } = required;
  const { allowed, version } = await rbac.authorize(userId, permission, action);

  if (!allowed) {
    denyPermission(logger, userId, op, permission, action, version, log);
  }

  // Plan A7: only the critical operations (the RBAC admin API) are audited on success.
  // Keyed on the declared permission, not the URL, so renaming a route can't drop the audit.
  if (permission === 'rbac') {
    logger.log(
      `rbac.admitted ${actorPart(userId, log)}op=${op} permission=${permission} action=${action} version=${version}`,
    );
  }
}

/** 403 + the audit line (plan A7). `version` is null when no policy lookup was made. */
function denyPermission(
  logger: Logger,
  userId: string,
  op: string,
  permission: string | null,
  action: string | null,
  version: number | null,
  log: PermissionLogOptions,
): never {
  logger.warn(
    `rbac.denied ${actorPart(userId, log)}op=${op} permission=${permission ?? '-'} action=${action ?? '-'} version=${version ?? '-'}`,
  );
  throw new ApiException(
    HttpStatus.FORBIDDEN,
    'permission_denied',
    'Permission denied',
  );
}

const actorPart = (userId: string, log: PermissionLogOptions): string =>
  log.omitActorFromLog ? '' : `actorUserId=${userId} `;

const unavailable = (): ApiException =>
  new ApiException(
    HttpStatus.SERVICE_UNAVAILABLE,
    'authorization_unavailable',
    'Authorization is temporarily unavailable',
  );
