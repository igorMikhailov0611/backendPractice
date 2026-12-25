import { randomUUID } from 'node:crypto';

import { Controller, Get } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { PolicyLoader } from '@/modules/rbac/policy-loader.service';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';
import { UserStatus } from '@/modules/users/entities/user.entity';
import { UserStatusReader } from '@/modules/auth/access/user-status-reader';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { grantPermission } from './e2e/rbac';

/** Counts handler calls: a refusal must happen BEFORE the handler runs. */
let handlerCalls = 0;

/** Test-only route guarded by `rbac@manage` (no real RBAC route exists before Step 8). */
@Controller('e2e-permission-probe')
class PermissionProbeController {
  @Get()
  @RequirePermission('rbac', 'manage')
  probe(): string {
    handlerCalls++;
    return 'reached';
  }
}

const PERMISSION_DENIED = {
  statusCode: 403,
  code: 'permission_denied',
  message: 'Permission denied',
};
const AUTHORIZATION_UNAVAILABLE = {
  statusCode: 503,
  code: 'authorization_unavailable',
  message: 'Authorization is temporarily unavailable',
};

describe('Guard chain: access → CSRF → RBAC (e2e, RBAC Step 4)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;

  beforeAll(async () => {
    app = await createE2eApp({ controllers: [PermissionProbeController] });
    db = app.get(DataSource);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    handlerCalls = 0;
    await resetDatabase(app);
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const PASSWORD = 'correct horse 42';

  /** Registers an active user with NO roles and logs in. */
  async function loggedInUser() {
    const email = `chain-${randomUUID()}@example.com`;
    const registered = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email, password: PASSWORD },
    });
    expect(registered.statusCode).toBe(201);

    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: PASSWORD },
    });
    expect(login.statusCode).toBe(204);

    return {
      userId: registered.json<{ id: string }>().id,
      accessToken: login.cookies.find((c) => c.name === 'access_token')!.value,
    };
  }

  const probe = (accessToken?: string) =>
    app.inject({
      method: 'GET',
      url: '/e2e-permission-probe',
      cookies: accessToken ? { access_token: accessToken } : {},
    });

  it('no cookie, on a route nobody is allowed → 401 invalid_session, not 403 (RBAC never asked)', async () => {
    const readVersion = jest.spyOn(app.get(PolicyLoader), 'readVersion');

    const res = await probe();

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'invalid_session' });
    expect(readVersion).not.toHaveBeenCalled();
    expect(handlerCalls).toBe(0);
  });

  it('a user holding the pair → 200, handler runs', async () => {
    const { userId, accessToken } = await loggedInUser();
    await grantPermission(app, userId, 'rbac', 'manage');

    const res = await probe(accessToken);

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('reached');
    expect(handlerCalls).toBe(1);
  });

  it('a user with no roles → 403 permission_denied, handler not called', async () => {
    const { accessToken } = await loggedInUser();

    const res = await probe(accessToken);

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(PERMISSION_DENIED);
    expect(handlerCalls).toBe(0);
  });

  it('a user holding another action of the same permission → 403', async () => {
    const { userId, accessToken } = await loggedInUser();
    await grantPermission(app, userId, 'rbac', 'audit');

    expect((await probe(accessToken)).json()).toEqual(PERMISSION_DENIED);
  });

  it('a policy change applies to the SAME access cookie on the next request (roles are not in the JWT)', async () => {
    const { userId, accessToken } = await loggedInUser();
    expect((await probe(accessToken)).statusCode).toBe(403);

    await grantPermission(app, userId, 'rbac', 'manage');

    expect((await probe(accessToken)).statusCode).toBe(200);
  });

  it('a blocked user, even holding the pair → 401 invalid_session (access check comes first)', async () => {
    const { userId, accessToken } = await loggedInUser();
    await grantPermission(app, userId, 'rbac', 'manage');
    await db.query('UPDATE users SET status = $1 WHERE id = $2', [
      UserStatus.Blocked,
      userId,
    ]);

    const res = await probe(accessToken);

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'invalid_session' });
  });

  it('users DB unreachable during the access check → 503 authorization_unavailable (not 401)', async () => {
    const { accessToken } = await loggedInUser();
    jest.spyOn(app.get(UserStatusReader), 'findStatusById').mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      }),
    );

    const res = await probe(accessToken);

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual(AUTHORIZATION_UNAVAILABLE);
    expect(handlerCalls).toBe(0);
  });

  it('RBAC version unreadable → 503 authorization_unavailable (not 403)', async () => {
    const { userId, accessToken } = await loggedInUser();
    await grantPermission(app, userId, 'rbac', 'manage');
    jest
      .spyOn(app.get(PolicyLoader), 'readVersion')
      .mockRejectedValue(new Error('connect ECONNREFUSED'));

    const res = await probe(accessToken);

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual(AUTHORIZATION_UNAVAILABLE);
    expect(handlerCalls).toBe(0);
  });
});
