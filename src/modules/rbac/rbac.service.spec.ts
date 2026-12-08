import { HttpStatus, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { ApiException } from '@/core/http/api-exception';

import { PolicyLoader } from './policy-loader.service';
import { buildSnapshot, PolicySnapshot } from './policy-snapshot';
import { RbacService } from './rbac.service';

/** A snapshot at `version` where `alice` holds users@read, nothing else. */
const snapshotAt = (version: number): PolicySnapshot =>
  buildSnapshot({
    version,
    permissions: [{ id: 'p', name: 'users' }],
    permissionActions: [{ id: 'a', permissionId: 'p', name: 'read' }],
    grants: [{ id: 'g', roleId: 'r', permissionId: 'p', allActions: false }],
    grantActions: [{ grantId: 'g', permissionActionId: 'a' }],
    userRoles: [{ userId: 'alice', roleId: 'r' }],
  });

/** A promise you resolve or reject by hand: lets a test hold a reload "in flight". */
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const expect503 = async (call: Promise<unknown>) => {
  const error = await call.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ApiException);
  expect((error as ApiException).getStatus()).toBe(
    HttpStatus.SERVICE_UNAVAILABLE,
  );
  expect((error as ApiException).code).toBe('authorization_unavailable');
};

describe('RbacService', () => {
  const loader = { readVersion: jest.fn(), load: jest.fn() };
  let rbac: RbacService;

  beforeEach(async () => {
    jest.resetAllMocks();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();

    const moduleRef = await Test.createTestingModule({
      providers: [RbacService, { provide: PolicyLoader, useValue: loader }],
    }).compile();
    rbac = moduleRef.get(RbacService);
  });

  describe('version check', () => {
    it('first call loads the snapshot and decides on it', async () => {
      loader.readVersion.mockResolvedValue(1);
      loader.load.mockResolvedValue(snapshotAt(1));

      await expect(rbac.authorize('alice', 'users', 'read')).resolves.toEqual({
        allowed: true,
        version: 1,
      });
      await expect(rbac.authorize('bob', 'users', 'read')).resolves.toEqual({
        allowed: false,
        version: 1,
      });
      expect(rbac.isSnapshotLoaded).toBe(true);
    });

    it('same version → no reload, only the version read', async () => {
      loader.readVersion.mockResolvedValue(1);
      loader.load.mockResolvedValue(snapshotAt(1));

      await rbac.authorize('alice', 'users', 'read');
      await rbac.authorize('alice', 'users', 'read');
      await rbac.authorize('alice', 'users', 'read');

      expect(loader.readVersion).toHaveBeenCalledTimes(3);
      expect(loader.load).toHaveBeenCalledTimes(1);
    });

    it('a new version → full reload and the new snapshot is used', async () => {
      loader.readVersion.mockResolvedValueOnce(1).mockResolvedValueOnce(2);
      loader.load
        .mockResolvedValueOnce(snapshotAt(1))
        .mockResolvedValueOnce(snapshotAt(2));

      await rbac.authorize('alice', 'users', 'read');
      const second = await rbac.authorize('alice', 'users', 'read');

      expect(second.version).toBe(2);
      expect(loader.load).toHaveBeenCalledTimes(2);
    });

    it('version read fails → 503, the loader is not called', async () => {
      loader.readVersion.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect503(rbac.authorize('alice', 'users', 'read'));
      expect(loader.load).not.toHaveBeenCalled();
    });
  });

  describe('fail closed (RBAC doc 1.3.6)', () => {
    it('reload fails → 503 and the OLD snapshot is not used', async () => {
      loader.readVersion.mockResolvedValueOnce(1).mockResolvedValueOnce(2);
      loader.load
        .mockResolvedValueOnce(snapshotAt(1))
        .mockRejectedValueOnce(new Error('boom'));

      await rbac.authorize('alice', 'users', 'read'); // v1 loaded
      await expect503(rbac.authorize('alice', 'users', 'read')); // v2 fails

      expect(rbac.isSnapshotLoaded).toBe(false);
    });

    it('after a failure the next call retries and recovers', async () => {
      loader.readVersion.mockResolvedValue(2);
      loader.load
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce(snapshotAt(2));

      await expect503(rbac.authorize('alice', 'users', 'read'));
      await expect(rbac.authorize('alice', 'users', 'read')).resolves.toEqual({
        allowed: true,
        version: 2,
      });
    });
  });

  describe('loadInitialSnapshot (startup, after the bootstrap)', () => {
    it('loads the snapshot → true, readiness on, the next request reuses it', async () => {
      loader.load.mockResolvedValue(snapshotAt(3));
      loader.readVersion.mockResolvedValue(3);

      await expect(rbac.loadInitialSnapshot()).resolves.toBe(true);
      expect(rbac.isSnapshotLoaded).toBe(true);

      await rbac.authorize('alice', 'users', 'read');
      expect(loader.load).toHaveBeenCalledTimes(1);
    });

    it('a failed load does NOT throw (no crash at boot) → false, readiness stays off', async () => {
      loader.load.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(rbac.loadInitialSnapshot()).resolves.toBe(false);
      expect(rbac.isSnapshotLoaded).toBe(false);
    });
  });

  describe('refreshSnapshot (readiness, Step 13)', () => {
    it('version unchanged → true, no reload', async () => {
      loader.readVersion.mockResolvedValue(1);
      loader.load.mockResolvedValue(snapshotAt(1));
      await rbac.loadInitialSnapshot();

      await expect(rbac.refreshSnapshot()).resolves.toBe(true);
      expect(loader.load).toHaveBeenCalledTimes(1);
    });

    it('no snapshot yet → reloads, true, isSnapshotLoaded on', async () => {
      loader.readVersion.mockResolvedValue(2);
      loader.load.mockResolvedValue(snapshotAt(2));

      await expect(rbac.refreshSnapshot()).resolves.toBe(true);
      expect(rbac.isSnapshotLoaded).toBe(true);
    });

    it('reload fails → false, never throws, snapshot dropped', async () => {
      loader.readVersion.mockResolvedValue(1);
      loader.load.mockResolvedValueOnce(snapshotAt(1));
      await rbac.loadInitialSnapshot();
      loader.readVersion.mockResolvedValue(2);
      loader.load.mockRejectedValue(new Error('db down'));

      await expect(rbac.refreshSnapshot()).resolves.toBe(false);
      expect(rbac.isSnapshotLoaded).toBe(false);
    });

    it('version read fails → false, never throws', async () => {
      loader.readVersion.mockRejectedValue(new Error('db down'));

      await expect(rbac.refreshSnapshot()).resolves.toBe(false);
    });
  });

  describe('single-flight reload', () => {
    it('concurrent calls on a new version share ONE load', async () => {
      loader.readVersion.mockResolvedValue(1);
      const pending = deferred<PolicySnapshot>();
      loader.load.mockReturnValue(pending.promise);

      const calls = Array.from({ length: 10 }, () =>
        rbac.authorize('alice', 'users', 'read'),
      );
      await new Promise(setImmediate); // let every call reach the reload
      pending.resolve(snapshotAt(1));
      const results = await Promise.all(calls);

      expect(loader.load).toHaveBeenCalledTimes(1);
      expect(results.every((r) => r.allowed && r.version === 1)).toBe(true);
    });

    it('concurrent calls during a failing load all get 503, still one load', async () => {
      loader.readVersion.mockResolvedValue(1);
      const pending = deferred<PolicySnapshot>();
      loader.load.mockReturnValue(pending.promise);

      const calls = Array.from({ length: 5 }, () =>
        rbac.authorize('alice', 'users', 'read').catch((e: unknown) => e),
      );
      await new Promise(setImmediate);
      pending.reject(new Error('boom'));
      const results = await Promise.all(calls);

      expect(loader.load).toHaveBeenCalledTimes(1);
      expect(results.every((r) => r instanceof ApiException)).toBe(true);
    });

    it('a caller that joined an OLDER in-flight load reloads again', async () => {
      // Call A sees v1 and starts loading. While it is in flight, an admin commits v2;
      // call B reads v2, joins A's load, gets v1 back, and must not decide on it.
      loader.readVersion.mockResolvedValueOnce(1).mockResolvedValueOnce(2);
      const first = deferred<PolicySnapshot>();
      loader.load
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce(snapshotAt(2));

      const a = rbac.authorize('alice', 'users', 'read');
      const b = rbac.authorize('alice', 'users', 'read');
      await new Promise(setImmediate);
      first.resolve(snapshotAt(1));

      await expect(a).resolves.toMatchObject({ version: 1 });
      await expect(b).resolves.toMatchObject({ version: 2 });
      expect(loader.load).toHaveBeenCalledTimes(2);
    });
  });
});
