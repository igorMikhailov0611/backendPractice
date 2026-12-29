import { Logger } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import type { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import type { RbacService } from '@/modules/rbac/rbac.service';
import { UserStatus } from '@/modules/users/entities/user.entity';

import { TokenRejectedError, type TokenService } from '../token.service';
import { ProtectedChain } from './protected-chain.service';
import type { UserStatusReader } from './user-status-reader';

const USER_ID = '6f1c2d3e-0000-4000-8000-000000000042';
const PAIR = { permission: 'users', action: 'delete' };
const OP = 'DeletionController.confirm';

/**
 * `run()`: the whole chain a receipt route's handler runs itself (deletion plan B4). The single
 * steps are covered through the guards' specs (access-token / csrf / permission), which delegate to
 * the same methods; this proves the ORDER and the side effects of running them together.
 */
describe('ProtectedChain.run', () => {
  const tokens = { verify: jest.fn() };
  const statuses = { findStatusById: jest.fn() };
  const rbac = { authorize: jest.fn() };
  const config = { get: () => 'https://app.example.com' };
  let chain: ProtectedChain;
  let warnings: string[];

  const request = (overrides: Partial<FastifyRequest> = {}) =>
    ({
      method: 'POST',
      protocol: 'http',
      host: 'api.example.com',
      headers: {},
      cookies: { access_token: 'jwt' },
      ...overrides,
    }) as FastifyRequest;

  const failure = (req: FastifyRequest) =>
    chain.run(req, PAIR, OP).then(
      () => {
        throw new Error('let through');
      },
      (e: unknown) => e as ApiException,
    );

  beforeEach(() => {
    jest.resetAllMocks();
    tokens.verify.mockResolvedValue(USER_ID);
    statuses.findStatusById.mockResolvedValue({
      id: USER_ID,
      status: UserStatus.Active,
    });
    rbac.authorize.mockResolvedValue({ allowed: true, version: 7 });
    chain = new ProtectedChain(
      tokens as unknown as TokenService,
      statuses as unknown as UserStatusReader,
      rbac as unknown as RbacService,
      config as unknown as ConfigService,
    );
    warnings = [];
    jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation((m: string) => void warnings.push(m));
  });
  afterEach(() => jest.restoreAllMocks());

  it('all steps pass → returns the actor id and sets request.user like AccessTokenGuard', async () => {
    const req = request();

    await expect(chain.run(req, PAIR, OP)).resolves.toBe(USER_ID);

    expect(req.user).toEqual({ userId: USER_ID });
    expect(tokens.verify).toHaveBeenCalledWith('jwt', 'access');
    expect(rbac.authorize).toHaveBeenCalledWith(USER_ID, 'users', 'delete');
  });

  it('no cookie → 401 invalid_session, no DB read, no RBAC', async () => {
    const error = await failure(request({ cookies: {} }));

    expect(error.getStatus()).toBe(401);
    expect(error.code).toBe('invalid_session');
    expect(statuses.findStatusById).not.toHaveBeenCalled();
    expect(rbac.authorize).not.toHaveBeenCalled();
    expect(warnings).toEqual(['access.rejected category=missing']);
  });

  it('a rejected token → 401 with its category in the log', async () => {
    tokens.verify.mockRejectedValue(new TokenRejectedError('expired'));

    expect((await failure(request())).code).toBe('invalid_session');
    expect(warnings).toEqual(['access.rejected category=expired']);
  });

  it.each([UserStatus.Deleting, UserStatus.Blocked])(
    'a %s user → 401 before CSRF and RBAC',
    async (status) => {
      statuses.findStatusById.mockResolvedValue({ id: USER_ID, status });

      const error = await failure(
        request({ headers: { origin: 'https://evil.test' } }),
      );

      expect(error.code).toBe('invalid_session');
      expect(rbac.authorize).not.toHaveBeenCalled();
    },
  );

  it('users DB unreachable → 503 authorization_unavailable, not 401', async () => {
    statuses.findStatusById.mockRejectedValue(
      Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }),
    );

    const error = await failure(request());

    expect(error.getStatus()).toBe(503);
    expect(error.code).toBe('authorization_unavailable');
  });

  it('an untrusted Origin → 403 csrf_rejected, and RBAC is not asked', async () => {
    const error = await failure(
      request({ headers: { origin: 'https://evil.test' } }),
    );

    expect(error.code).toBe('csrf_rejected');
    expect(rbac.authorize).not.toHaveBeenCalled();
    expect(warnings).toEqual(['csrf.rejected reason=untrusted_origin']);
  });

  it('a trusted Origin with the custom header passes', async () => {
    await expect(
      chain.run(
        request({
          headers: {
            origin: 'https://app.example.com',
            'x-csrf-protection': '1',
          },
        }),
        PAIR,
        OP,
      ),
    ).resolves.toBe(USER_ID);
  });

  it('pair not granted → 403 permission_denied with the rbac.denied line', async () => {
    rbac.authorize.mockResolvedValue({ allowed: false, version: 7 });

    const error = await failure(request());

    expect(error.code).toBe('permission_denied');
    expect(warnings).toEqual([
      `rbac.denied actorUserId=${USER_ID} op=${OP} permission=users action=delete version=7`,
    ]);
  });

  it('omitActorFromLog → the same 403, rbac.denied without actorUserId (deletion doc 1.5)', async () => {
    rbac.authorize.mockResolvedValue({ allowed: false, version: 7 });

    const error = await chain
      .run(request(), PAIR, OP, { omitActorFromLog: true })
      .then(
        () => {
          throw new Error('expected a refusal');
        },
        (e: unknown) => e as ApiException,
      );

    expect(error.code).toBe('permission_denied');
    expect(warnings).toEqual([
      `rbac.denied op=${OP} permission=users action=delete version=7`,
    ]);
  });
});
