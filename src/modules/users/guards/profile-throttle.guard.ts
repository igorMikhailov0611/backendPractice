import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import {
  InjectThrottlerStorage,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import type { FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';

/** One-minute window: the limits are "per minute" (viewing doc 1.6). */
export const PROFILE_THROTTLE_TTL_MS = 60_000;

/** Whose data the request reads, from the caller's point of view. Each has its own bucket. */
export type ProfileScope = 'self' | 'foreign';

/** The route params this guard reads. Raw strings: the guard runs BEFORE UserIdParamDto. */
type ProfileRequest = FastifyRequest<{ Params: { userId?: string } }>;

/**
 * Per-USER rate limit on `GET /users/{id}` and `GET /users/{id}/photo` (viewing doc 1.6, plan Step 7):
 * PROFILE_RATE_LIMIT_SELF for the caller's own id, PROFILE_RATE_LIMIT_FOREIGN for every other id
 * (one shared bucket, so walking through many ids is what gets limited: anti-scraping).
 *
 * WHY a route guard (`@UseGuards`), not one more named throttler in ThrottlerModule: the global
 * throttler runs before AccessTokenGuard, so `request.user` does not exist yet and only the IP can be
 * the key. Nest runs route guards after every global guard, so here the user is known AND
 * `users@read` has passed: a caller without the permission gets 403 without spending the budget.
 *
 * WHY not `extends ThrottlerGuard`: that runs EVERY named throttler again (`default` included), so
 * each profile request would count twice against the IP limit. Calling the storage directly counts
 * exactly one bucket. It is the same storage as the global limit (in memory, one instance; a shared
 * store like Redis later replaces both at once).
 *
 * The limit is read from config on every request, so e2e tests can lower it with `overrideConfig`.
 */
@Injectable()
export class ProfileThrottleGuard implements CanActivate {
  // Same logger name and line format as LoggingThrottlerGuard: one search finds every 429.
  private readonly logger = new Logger('Throttler');

  constructor(
    @InjectThrottlerStorage() private readonly storage: ThrottlerStorage,
    private readonly config: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ProfileRequest>();
    const { actorUserId, scope } = this.scopeOf(request);

    const throttler = `profile_${scope}`;
    const limit = Number(
      this.config.get(
        scope === 'self'
          ? 'PROFILE_RATE_LIMIT_SELF'
          : 'PROFILE_RATE_LIMIT_FOREIGN',
      ),
    );

    // The key includes the scope: in this storage a blocked flag belongs to the KEY, so one shared
    // key would let a blocked foreign bucket block the caller's own profile too.
    const { isBlocked, timeToBlockExpire } = await this.storage.increment(
      `${throttler}:${actorUserId}`,
      PROFILE_THROTTLE_TTL_MS,
      limit,
      PROFILE_THROTTLE_TTL_MS, // blocked for one window once over the limit (the stock default)
      throttler,
    );
    if (!isBlocked) {
      return true;
    }

    // No user id, no target id: the limit name and route are enough to spot abuse in aggregate.
    this.logger.warn(
      `rate_limit.exceeded throttler=${throttler} ` +
        `route=${context.getClass().name}.${context.getHandler().name}`,
    );
    throw new ApiException(
      HttpStatus.TOO_MANY_REQUESTS,
      'rate_limit_exceeded',
      'Too many requests',
      // The storage rounds up; never tell a client "retry in 0 seconds".
      { retryAfterSeconds: Math.max(1, timeToBlockExpire) },
    );
  }

  /**
   * Who is asking, and is it about their own data? `request.user` is set by AccessTokenGuard
   * (a global guard, so it has run); `request.params.userId` is the raw path segment.
   */
  private scopeOf(request: ProfileRequest): {
    actorUserId: string;
    scope: ProfileScope;
  } {
    const actorUserId = request.user?.userId;
    if (!actorUserId) {
      // AccessTokenGuard (global) always runs first on these routes: no user = a wiring bug
      // (e.g. @Public()), not a client mistake. Plain Error → 500 + stack in the log, like @CurrentUser().
      throw new Error(
        'ProfileThrottleGuard on a route without an authenticated user',
      );
    }
    // Compared as sent, like OwnershipService. No param → the stricter bucket.
    const scope: ProfileScope =
      request.params.userId === actorUserId ? 'self' : 'foreign';
    return { actorUserId, scope };
  }
}
