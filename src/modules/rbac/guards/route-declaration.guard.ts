import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ApiException } from '@/core/http/api-exception';

import { RouteDeclaration } from '../route-declarations';
import { RouteDeclarationsService } from '../route-declarations.service';
import { RouteAccess } from '../types/route-access';

/**
 * First guard after the throttler (plan A3). Looks the handler up in the startup registry:
 * - missing or invalid declaration → 503 `authorization_unavailable` (authorization doc 1.3.2),
 *   BEFORE the access check, so even a guest gets 503 rather than 401 and the handler never runs;
 * - otherwise records on `request.routeAccess` what the next guards must do.
 */
@Injectable()
export class RouteDeclarationGuard implements CanActivate {
  private readonly logger = new Logger(RouteDeclarationGuard.name);

  constructor(private readonly declarations: RouteDeclarationsService) {}

  canActivate(context: ExecutionContext): boolean {
    const declaration = this.declarations.find(context.getHandler());

    if (!declaration) {
      this.logger.error(
        `rbac.unavailable dependency=route_configuration op=${context.getClass().name}.${context.getHandler().name}`,
      );
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'authorization_unavailable',
        'Authorization is temporarily unavailable',
      );
    }

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    request.routeAccess = resolveAccess(declaration, request);
    return true;
  }
}

function resolveAccess(
  declaration: RouteDeclaration,
  request: FastifyRequest,
): RouteAccess {
  switch (declaration.kind) {
    case 'public':
      return { skipAccessCheck: true, required: null };
    case 'protected':
      return { skipAccessCheck: false, required: declaration.requirement };
    case 'receipt': {
      // Fastify lowercases incoming header names. Only presence matters here; the handler
      // verifies the receipt itself. Absent → the ordinary chain with the fallback pair
      // (none → PermissionGuard denies, default-deny).
      const present =
        request.headers[declaration.header.toLowerCase()] !== undefined;
      return present
        ? { skipAccessCheck: true, required: null }
        : { skipAccessCheck: false, required: declaration.fallback };
    }
  }
}
