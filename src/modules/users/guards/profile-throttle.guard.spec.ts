import type { ExecutionContext } from '@nestjs/common';
import { ThrottlerStorageService } from '@nestjs/throttler';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';

import {
  PROFILE_THROTTLE_TTL_MS,
  ProfileThrottleGuard,
} from './profile-throttle.guard';

const ME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

class UsersController {}
/** Only its `.name` is read, for the log line. */
function getById() {}

/** A request as the guard sees it: after AccessTokenGuard (user), before the pipe (raw param). */
const contextFor = (
  user: { userId: string } | undefined,
  userId: string,
): ExecutionContext =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ user, params: { userId } }) }),
    getClass: () => UsersController,
    getHandler: () => getById,
  }) as unknown as ExecutionContext;

/**
 * Uses the REAL in-memory ThrottlerStorageService (not a mock), so the counting, the block and the
 * window reset are the library's actual behaviour. Fake timers move both setTimeout and Date.now.
 */
describe('ProfileThrottleGuard', () => {
  let storage: ThrottlerStorageService;
  let guard: ProfileThrottleGuard;
  const limits = {
    PROFILE_RATE_LIMIT_SELF: '3',
    PROFILE_RATE_LIMIT_FOREIGN: '2',
  };

  beforeEach(() => {
    jest.useFakeTimers();
    storage = new ThrottlerStorageService();
    const config = {
      get: (key: keyof typeof limits) => limits[key],
    } as unknown as ConfigService;
    guard = new ProfileThrottleGuard(storage, config);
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

  it('no authenticated user (a guard-order bug) → fails CLOSED with a plain Error, not a pass', async () => {
    await expect(guard.canActivate(contextFor(undefined, ME))).rejects.toThrow(
      Error,
    );
    await expect(
      guard.canActivate(contextFor(undefined, ME)),
    ).rejects.not.toBeInstanceOf(ApiException);
  });
});
