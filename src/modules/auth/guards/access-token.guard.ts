import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ProtectedChain } from '../access/protected-chain.service';
import '../types/authenticated-user';
import '@/modules/rbac/types/route-access';

export type { AccessRejectionCategory } from '../access/protected-chain.service';

/**
 * Global guard, spec §1 stages 1–2 (plan A6): JWT from the `access_token` cookie → the user
 * exists and is `active`. Default-deny: it runs unless RouteDeclarationGuard marked the request
 * `skipAccessCheck` (a public route, or a receipt route with its header present).
 *
 * The check itself lives in ProtectedChain (deletion plan B4), so a receipt route's handler can run
 * exactly the same code. Same answers (401 / 503) and same `access.rejected` log lines as before.
 *
 * Registered as APP_GUARD in AuthModule, after the throttler and RouteDeclarationGuard
 * (RBAC plan A3), so a flood of bad tokens is rate-limited before any JWT or DB work.
 */
@Injectable()
export class AccessTokenGuard implements CanActivate {
  constructor(private readonly chain: ProtectedChain) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();

    // The decision comes from the startup registry (via RouteDeclarationGuard), not from
    // re-reading @Public() here: one source of truth. No mark at all → fail closed, check access.
    if (request.routeAccess?.skipAccessCheck === true) return true;

    request.user = { userId: await this.chain.authenticate(request) };
    return true;
  }
}
