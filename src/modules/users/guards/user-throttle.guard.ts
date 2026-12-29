import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerStorage,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import type { FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import type { Config } from '@/core/config/config.types';
import { ApiException } from '@/core/http/api-exception';

/** Config keys that hold a numeric per-user limit. */
type LimitKey = Extract<
  keyof Config,
  | 'PROFILE_RATE_LIMIT_SELF'
  | 'PROFILE_RATE_LIMIT_FOREIGN'
  | 'PROFILE_WRITE_RATE_LIMIT'
  | 'EMAIL_CHANGE_RATE_LIMIT'
  | 'DELETION_CHALLENGE_RATE_LIMIT'
  | 'USER_LIST_RATE_LIMIT_USER'
  | 'TRANSFORM_HISTORY_RATE_LIMIT'
>;

/**
 * One per-user budget. `limit` is a config key (read per request, so e2e can lower it), or a pair
 * when the caller's OWN id and other ids get separate budgets (`<name>_self` / `<name>_foreign`).
 */
export interface UserThrottleBucket {
  name: string;
  ttlMs: number;
  limit: LimitKey | { self: LimitKey; foreign: LimitKey };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Viewing doc 1.6: profile + photo reads, per minute, self 120 / foreign 60 (all foreign ids share one). */
export const PROFILE_READ_BUCKET: UserThrottleBucket = {
  name: 'profile',
  ttlMs: MINUTE,
  limit: {
    self: 'PROFILE_RATE_LIMIT_SELF',
    foreign: 'PROFILE_RATE_LIMIT_FOREIGN',
  },
};

/** Update doc 1.6: PATCH + photo PUT/DELETE share 30 state-changing requests per user per hour. */
export const PROFILE_WRITE_BUCKET: UserThrottleBucket = {
  name: 'profile_write',
  ttlMs: HOUR,
  limit: 'PROFILE_WRITE_RATE_LIMIT',
};

/** Update doc 1.6: at most 5 email-change messages (initiate + resend) per user per hour. */
export const EMAIL_CHANGE_BUCKET: UserThrottleBucket = {
  name: 'email_change',
  ttlMs: HOUR,
  limit: 'EMAIL_CHANGE_RATE_LIMIT',
};

/** Deletion doc 1.6: at most 5 deletion-challenge messages (initiate + resend) per user per hour. */
export const DELETION_CHALLENGE_BUCKET: UserThrottleBucket = {
  name: 'deletion_challenge',
  ttlMs: HOUR,
  limit: 'DELETION_CHALLENGE_RATE_LIMIT',
};

/** Listing doc 1.6: `GET /admin/users`, 60 requests per actor per minute (the per-IP 120 is a named throttler). */
export const USER_LIST_BUCKET: UserThrottleBucket = {
  name: 'user_list',
  ttlMs: MINUTE,
  limit: 'USER_LIST_RATE_LIMIT_USER',
};

/**
 * History doc 1.6: 60 reads of the transformation history per caller per minute. The own and the admin
 * route share it, so an admin cannot double the budget by switching between them.
 */
export const TRANSFORMATION_HISTORY_BUCKET: UserThrottleBucket = {
  name: 'transformation_history',
  ttlMs: MINUTE,
  limit: 'TRANSFORM_HISTORY_RATE_LIMIT',
};

export const USER_THROTTLE_KEY = 'throttle:user';

/** Puts a route on a per-user budget: the bucket as metadata + the guard that enforces it. */
export const UserThrottle = (bucket: UserThrottleBucket) =>
  applyDecorators(
    SetMetadata(USER_THROTTLE_KEY, bucket),
    UseGuards(UserThrottleGuard),
  );

/** The route params this guard reads. Raw strings: the guard runs BEFORE UserIdParamDto. */
type UserRequest = FastifyRequest<{ Params: { userId?: string } }>;

/**
 * Per-USER rate limits, configured per route with `@UserThrottle(bucket)` (update plan "Per-user
 * throttling": the viewing-era ProfileThrottleGuard, generalized).
 *
 * WHY a route guard, not one more named throttler in ThrottlerModule: the global throttler runs before
 * AccessTokenGuard, so `request.user` does not exist yet and only the IP can be the key. Nest runs
 * route guards after every global guard, so here the user is known AND the route's permission has
 * passed: a caller without it gets 403 without spending the budget.
 *
 * WHY not `extends ThrottlerGuard`: that runs EVERY named throttler again (`default` included), so
 * each request would count twice against the IP limit. Calling the storage directly counts exactly
 * one bucket. Same in-memory storage as the global limit (one instance; Redis later replaces both).
 *
 * A route guard also runs before pipes, so a 400 still costs one request: intended, malformed
 * requests are not a way around the budget.
 */
@Injectable()
export class UserThrottleGuard implements CanActivate {
  // Same logger name and line format as LoggingThrottlerGuard: one search finds every 429.
  private readonly logger = new Logger('Throttler');

  constructor(
    @InjectThrottlerStorage() private readonly storage: ThrottlerStorage,
    private readonly config: ConfigService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const bucket = this.reflector.getAllAndOverride<
      UserThrottleBucket | undefined
    >(USER_THROTTLE_KEY, [context.getHandler(), context.getClass()]);
    if (!bucket) {
      // `@UseGuards(UserThrottleGuard)` without `@UserThrottle(...)`: a wiring bug, fail closed (500).
      throw new Error(
        'UserThrottleGuard on a route without @UserThrottle(bucket)',
      );
    }

    const request = context.switchToHttp().getRequest<UserRequest>();
    const actorUserId = request.user?.userId;
    if (!actorUserId) {
      // AccessTokenGuard (global) always runs first on these routes: no user = a wiring bug
      // (e.g. @Public()), not a client mistake. Plain Error → 500 + stack in the log.
      throw new Error(
        'UserThrottleGuard on a route without an authenticated user',
      );
    }

    const { throttler, limitKey } = this.resolve(bucket, request, actorUserId);
    const limit = Number(this.config.get(limitKey));

    // The key includes the throttler name: in this storage a blocked flag belongs to the KEY, so one
    // shared key would let a blocked foreign bucket block the caller's own profile too.
    const { isBlocked, timeToBlockExpire } = await this.storage.increment(
      `${throttler}:${actorUserId}`,
      bucket.ttlMs,
      limit,
      bucket.ttlMs, // blocked for one window once over the limit (the stock default)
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
   * Which counter and which limit. Scoped buckets compare the raw path id with `request.user.userId`
   * as sent, like OwnershipService: `ABC…` is foreign for `abc…`. No param → the stricter bucket.
   */
  private resolve(
    bucket: UserThrottleBucket,
    request: UserRequest,
    actorUserId: string,
  ): { throttler: string; limitKey: LimitKey } {
    if (typeof bucket.limit === 'string') {
      return { throttler: bucket.name, limitKey: bucket.limit };
    }
    const self = request.params.userId === actorUserId;
    return {
      throttler: `${bucket.name}_${self ? 'self' : 'foreign'}`,
      limitKey: self ? bucket.limit.self : bucket.limit.foreign,
    };
  }
}
