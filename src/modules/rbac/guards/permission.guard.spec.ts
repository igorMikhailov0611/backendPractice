import { ExecutionContext, HttpStatus, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { FastifyRequest } from 'fastify';

import { ApiException } from '@/core/http/api-exception';

import type { PermissionPair } from '../decorators/require-permission.decorator';
import { RbacService } from '../rbac.service';
import type { RouteAccess } from '../types/route-access';
import { OmitActorFromLogs } from '../decorators/omit-actor-from-logs.decorator';
import { PermissionGuard } from './permission.guard';

const USER_ID = '6f1c2d3e-0000-4000-8000-000000000042';
const USERS_READ: PermissionPair = { permission: 'users', action: 'read' };
const RBAC_MANAGE: PermissionPair = { permission: 'rbac', action: 'manage' };

describe('PermissionGuard', () => {
  const rbac = { authorize: jest.fn() };
  let guard: PermissionGuard;
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  class UsersController {}
  /** A plain function named like a handler: what `context.getHandler()` returns. */
  function findOne(): void {}

  @OmitActorFromLogs()
  class DeletionController {}

  function contextFor(
    routeAccess: RouteAccess | undefined,
    // `null`, not `undefined`, means "no user": passing `undefined` would trigger the default.
    user: { userId: string } | null = { userId: USER_ID },
    controller: new () => unknown = UsersController,
  ): ExecutionContext {
    const request = {
      routeAccess,
      user: user ?? undefined,
    } as unknown as FastifyRequest;
    return {
      getHandler: () => findOne,
      getClass: () => controller,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
  }

  const protectedBy = (required: PermissionPair | null) =>
    contextFor({ skipAccessCheck: false, required });

  const failure = (context: ExecutionContext) =>
    guard
      .canActivate(context)
      .then(() => {
        throw new Error('request was let through');
      })
      .catch((e: unknown) => e as ApiException);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [PermissionGuard, { provide: RbacService, useValue: rbac }],
    }).compile();
    guard = moduleRef.get(PermissionGuard);
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    rbac.authorize.mockReset();
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  describe('skipped routes (public, receipt header present)', () => {
    it('→ true without asking RBAC, even with no user', async () => {
      const context = contextFor(
        { skipAccessCheck: true, required: null },
        null,
      );

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(rbac.authorize).not.toHaveBeenCalled();
    });
  });

  describe('the pair checked is the one the ROUTE declared', () => {
    it.each([USERS_READ, RBAC_MANAGE, { permission: 'files', action: 'x' }])(
      'route declares $permission@$action → authorize asks exactly for that pair',
      async (pair) => {
        rbac.authorize.mockResolvedValue({ allowed: true, version: 1 });

        await guard.canActivate(protectedBy(pair));

        expect(rbac.authorize).toHaveBeenCalledWith(
          USER_ID,
          pair.permission,
          pair.action,
        );
      },
    );
  });

  describe('allowed', () => {
    it('authorize(userId, permission, action) → allowed → true', async () => {
      rbac.authorize.mockResolvedValue({ allowed: true, version: 7 });

      await expect(guard.canActivate(protectedBy(USERS_READ))).resolves.toBe(
        true,
      );
      expect(rbac.authorize).toHaveBeenCalledWith(USER_ID, 'users', 'read');
    });

    it('an ordinary permission is NOT audited as admitted (only critical ones are)', async () => {
      rbac.authorize.mockResolvedValue({ allowed: true, version: 7 });

      await guard.canActivate(protectedBy(USERS_READ));

      expect(log).not.toHaveBeenCalled();
    });

    it('rbac@… (the /admin/rbac/* routes) is audited as rbac.admitted with the version', async () => {
      rbac.authorize.mockResolvedValue({ allowed: true, version: 7 });

      await guard.canActivate(protectedBy(RBAC_MANAGE));

      expect(log).toHaveBeenCalledWith(
        `rbac.admitted actorUserId=${USER_ID} op=UsersController.findOne permission=rbac action=manage version=7`,
      );
    });
  });

  describe('denied → 403 permission_denied (authorization doc 1.3.4)', () => {
    it('authorize → not allowed → 403, audited as rbac.denied with the version', async () => {
      rbac.authorize.mockResolvedValue({ allowed: false, version: 7 });

      const err = await failure(protectedBy(USERS_READ));

      expect(err.getStatus()).toBe(HttpStatus.FORBIDDEN);
      expect(err.code).toBe('permission_denied');
      expect(warn).toHaveBeenCalledWith(
        `rbac.denied actorUserId=${USER_ID} op=UsersController.findOne permission=users action=read version=7`,
      );
    });

    it('the response reveals neither the pair nor the version', async () => {
      rbac.authorize.mockResolvedValue({ allowed: false, version: 7 });

      const body = JSON.stringify(
        (await failure(protectedBy(USERS_READ))).getResponse(),
      );

      expect(body).not.toMatch(/users|read|7/);
    });

    it('a receipt route without its header and with no fallback pair → 403 without asking RBAC', async () => {
      const err = await failure(protectedBy(null));

      expect(err.code).toBe('permission_denied');
      expect(rbac.authorize).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        `rbac.denied actorUserId=${USER_ID} op=UsersController.findOne permission=- action=- version=-`,
      );
    });
  });

  describe('@OmitActorFromLogs (deletion doc 1.5)', () => {
    const onDeletionRoute = (required: PermissionPair | null) =>
      contextFor(
        { skipAccessCheck: false, required },
        { userId: USER_ID },
        DeletionController,
      );

    it('rbac.denied without actorUserId; same 403 as anywhere else', async () => {
      rbac.authorize.mockResolvedValue({ allowed: false, version: 7 });

      const err = await failure(onDeletionRoute(USERS_READ));

      expect(err.code).toBe('permission_denied');
      expect(warn).toHaveBeenCalledWith(
        'rbac.denied op=DeletionController.findOne permission=users action=read version=7',
      );
    });

    it('also for the receipt route without header and fallback pair', async () => {
      await failure(onDeletionRoute(null));

      expect(warn).toHaveBeenCalledWith(
        'rbac.denied op=DeletionController.findOne permission=- action=- version=-',
      );
    });
  });

  describe('fail closed → 503 authorization_unavailable', () => {
    it('RBAC unavailable (version read / reload failed): its 503 propagates unchanged', async () => {
      const unavailable = new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'authorization_unavailable',
        'Authorization is temporarily unavailable',
      );
      rbac.authorize.mockRejectedValue(unavailable);

      await expect(guard.canActivate(protectedBy(USERS_READ))).rejects.toBe(
        unavailable,
      );
    });

    it.each([
      ['no routeAccess', contextFor(undefined)],
      [
        'no authenticated user',
        contextFor({ skipAccessCheck: false, required: USERS_READ }, null),
      ],
    ])(
      '%s (guard chain mis-wired) → 503, RBAC not asked',
      async (_, context) => {
        const err = await failure(context);

        expect(err.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
        expect(err.code).toBe('authorization_unavailable');
        expect(rbac.authorize).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalled();
      },
    );
  });
});
