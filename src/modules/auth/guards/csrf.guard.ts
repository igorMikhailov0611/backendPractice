import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ProtectedChain } from '../access/protected-chain.service';

/**
 * Global guard, spec §1 stage 3 (plan A6). Runs on EVERY route, @Public() and receipt ones included:
 * a forged login/logout/register is an attack too. Registered as APP_GUARD after
 * AccessTokenGuard, so the order is JWT → status → CSRF.
 *
 * The rules live in ProtectedChain.checkCsrf (deletion plan B4): same 403 `csrf_rejected`, same log.
 * CORS preflights (OPTIONS) never get here: @fastify/cors answers them in an onRequest hook.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(private readonly chain: ProtectedChain) {}

  canActivate(context: ExecutionContext): boolean {
    this.chain.checkCsrf(context.switchToHttp().getRequest<FastifyRequest>());
    return true;
  }
}
