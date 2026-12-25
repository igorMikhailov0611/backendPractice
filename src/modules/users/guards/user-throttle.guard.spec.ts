import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerStorageService } from '@nestjs/throttler';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';

import {
  EMAIL_CHANGE_BUCKET,
  PROFILE_READ_BUCKET,
  PROFILE_WRITE_BUCKET,
  USER_THROTTLE_KEY,
  type UserThrottleBucket,
  UserThrottleGuard,
} from './user-throttle.guard';

const PROFILE_THROTTLE_TTL_MS = PROFILE_READ_BUCKET.ttlMs;

const ME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

class UsersController {}

/** A fake handler carrying `@UserThrottle(bucket)` metadata, as the decorator would put it. */
const handlerWith = (bucket?: UserThrottleBucket) => {
  const handler = function getById() {};
  if (bucket) Reflect.defineMetadata(USER_THROTTLE_KEY, bucket, handler);
  return handler;
};
const READ_HANDLER = handlerWith(PROFILE_READ_BUCKET);

/** A request as the guard sees it: after AccessTokenGuard (user), before the pipe (raw param). */
const contextFor = (
  user: { userId: string } | undefined,
  userId: string,
  handler: () => void = READ_HANDLER,
): ExecutionContext =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ user, params: { userId } }) }),
    getClass: () => UsersController,
    getHandler: () => handler,
  }) as unknown as ExecutionContext;

/**
 * Uses the REAL in-memory ThrottlerStorageService (not a mock), so the counting, the block and the
 * window reset are the library's actual behaviour. Fake timers move both setTimeout and Date.now.
 */
describe('UserThrottleGuard', () => {
  let storage: ThrottlerStorageService;
  let guard: UserThrottleGuard;
  const limits = {
    PROFILE_RATE_LIMIT_SELF: '3',
    PROFILE_RATE_LIMIT_FOREIGN: '2',
    PROFILE_WRITE_RATE_LIMIT: '2',
    EMAIL_CHANGE_RATE_LIMIT: '1',
  };

  beforeEach(() => {
    jest.useFakeTimers();
    storage = new ThrottlerStorageService();
    const config = {
      get: (key: keyof typeof limits) => limits[key],
    } as unknown as ConfigService;
    guard = new UserThrottleGuard(storage, config, new Reflector());
  });
  afterEach(() => {
    storage.onApplicationShutdown();
    jest.useRealTimers();
  });

  /** Runs the guard: true, or the 429's status/code/retryAfterSeconds. */
  const hit = async (actor: string, target: string) => {
    try {
      return await guard.canActivate(contextFor({ userId: actor }, target));
    } catch (error) {
      if (!(error instanceof ApiException)) throw error;
      return {
        status: error.getStatus(),
        code: error.code,
        retryAfterSeconds: error.retryAfterSeconds,
      };
    }
  };
  const hits = async (n: number, actor: string, target: string) => {
    const results: unknown[] = [];
    for (let i = 0; i < n; i++) results.push(await hit(actor, target));
    return results;
  };

  describe('scope: self vs foreign', () => {
    it('own id → the SELF limit (3): 3 pass, the 4th is 429', async () => {
      const results = await hits(4, ME, ME);

      expect(results.slice(0, 3)).toEqual([true, true, true]);
      expect(results[3]).toEqual({
        status: 429,
        code: 'rate_limit_exceeded',
        retryAfterSeconds: 60,
      });
    });

    it('another id → the FOREIGN limit (2): 2 pass, the 3rd is 429', async () => {
      expect(await hits(3, ME, OTHER)).toEqual([
        true,
        true,
        expect.objectContaining({ status: 429 }),
      ]);
    });

    it('all foreign ids share ONE bucket (walking through ids is what gets limited)', async () => {
      await hit(ME, OTHER);
      await hit(ME, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');

      expect(await hit(ME, 'some_other-id')).toMatchObject({ status: 429 });
    });

    it('own id in a different case counts as FOREIGN (compared without conversion, like ownership)', async () => {
      await hits(2, ME, ME.toUpperCase());

      expect(await hit(ME, ME.toUpperCase())).toMatchObject({ status: 429 });
      expect(await hit(ME, ME)).toBe(true); // the self bucket is untouched
    });
  });

  describe('buckets are independent', () => {
    it('a blocked foreign bucket does not block the own profile', async () => {
      await hits(3, ME, OTHER);

      expect(await hit(ME, ME)).toBe(true);
    });

    it('one user being blocked does not affect another user', async () => {
      await hits(3, ME, OTHER);

      expect(await hit(OTHER, ME)).toBe(true);
    });
  });

  describe('the window', () => {
    it('after one minute the user may read again', async () => {
      await hits(3, ME, OTHER);
      expect(await hit(ME, OTHER)).toMatchObject({ status: 429 });

      jest.advanceTimersByTime(PROFILE_THROTTLE_TTL_MS + 1);

      expect(await hit(ME, OTHER)).toBe(true);
    });

    it('retryAfterSeconds counts down and never reaches 0', async () => {
      await hits(3, ME, OTHER);
      jest.advanceTimersByTime(PROFILE_THROTTLE_TTL_MS - 500);

      expect(await hit(ME, OTHER)).toMatchObject({ retryAfterSeconds: 1 });
    });

    it('reads the limit on every request (overrideConfig in e2e works without a restart)', async () => {
      limits.PROFILE_RATE_LIMIT_FOREIGN = '1';
      try {
        expect(await hits(2, ME, OTHER)).toEqual([
          true,
          expect.objectContaining({ status: 429 }),
        ]);
      } finally {
        limits.PROFILE_RATE_LIMIT_FOREIGN = '2';
      }
    });
  });

  describe('single-limit buckets (update doc 1.6)', () => {
    const hitWith = async (
      handler: () => void,
      actor: string,
      target: string,
    ) => {
      try {
        return await guard.canActivate(
          contextFor({ userId: actor }, target, handler),
        );
      } catch (error) {
        if (!(error instanceof ApiException)) throw error;
        return {
          status: error.getStatus(),
          retryAfterSeconds: error.retryAfterSeconds,
        };
      }
    };

    it('profile_write: one budget for own and foreign ids; the 3rd write in the hour → 429, retry in 1 h', async () => {
      const write = handlerWith(PROFILE_WRITE_BUCKET);

      expect(await hitWith(write, ME, ME)).toBe(true);
      expect(await hitWith(write, ME, OTHER)).toBe(true);
      expect(await hitWith(write, ME, ME)).toEqual({
        status: 429,
        retryAfterSeconds: 3600,
      });
    });

    it('writes and reads never share a budget', async () => {
      const write = handlerWith(PROFILE_WRITE_BUCKET);
      await hitWith(write, ME, ME);
      await hitWith(write, ME, ME);

      expect(await hit(ME, ME)).toBe(true);
    });

    it('email_change: its own budget (1 here); the window is one hour', async () => {
      const email = handlerWith(EMAIL_CHANGE_BUCKET);
      expect(await hitWith(email, ME, ME)).toBe(true);
      expect(await hitWith(email, ME, ME)).toMatchObject({ status: 429 });

      jest.advanceTimersByTime(EMAIL_CHANGE_BUCKET.ttlMs + 1);

      expect(await hitWith(email, ME, ME)).toBe(true);
    });

    it('a route with the guard but no @UserThrottle bucket → fails CLOSED (plain Error)', async () => {
      await expect(
        guard.canActivate(contextFor({ userId: ME }, ME, handlerWith())),
      ).rejects.not.toBeInstanceOf(ApiException);
    });
  });

  it('no authenticated user (a guard-order bug) → fails CLOSED with a plain Error, not a pass', async () => {
    await expect(guard.canActivate(contextFor(undefined, ME))).rejects.toThrow(
      Error,
    );
    await expect(
      guard.canActivate(contextFor(undefined, ME)),
    ).rejects.not.toBeInstanceOf(ApiException);
  });
});
