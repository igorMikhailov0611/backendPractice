import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { parseTrustedOrigins } from '@/core/config/config.validation';
import { ApiException } from '@/core/http/api-exception';

import { decideCsrf } from '../csrf-decision';

/**
 * Global guard, spec §1 stage 3 (plan A6). Runs on EVERY route, @Public() ones included:
 * a forged login/logout/register is an attack too. Registered as APP_GUARD after
 * AccessTokenGuard, so the order is JWT → status → CSRF.
 *
 * CORS preflights (OPTIONS) never get here: @fastify/cors answers them in an onRequest hook.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly logger = new Logger(CsrfGuard.name);
  private readonly trustedOrigins: ReadonlySet<string>;

  constructor(config: ConfigService) {
    // The same parser main.ts uses for CORS, so the two lists can never disagree.
    this.trustedOrigins = new Set(
      parseTrustedOrigins(config.get('TRUSTED_ORIGINS')),
    );
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<FastifyRequest>();

    const decision = decideCsrf({
      method: request.method,
      origin: singleHeader(request.headers.origin),
      // A browser always sets Host to the server it talks to; a page can't forge it.
      // Behind a TLS proxy, `protocol` needs Fastify `trustProxy` (out of scope, plan A6).
      ownOrigin: `${request.protocol}://${request.host}`,
      csrfHeader: singleHeader(request.headers['x-csrf-protection']),
      trustedOrigins: this.trustedOrigins,
    });
    if (decision.allow) return true;

    // The Origin value is not logged: plan A8 logs ids and categories only.
    this.logger.warn(
      `csrf.rejected reason=${decision.reason} requestId=${request.id}`,
    );
    throw new ApiException(
      HttpStatus.FORBIDDEN,
      'csrf_rejected',
      'Cross-site request rejected',
    );
  }
}

/** A header sent twice arrives as an array: ambiguous, so it counts as absent. */
function singleHeader(
  value: string | string[] | undefined,
): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
