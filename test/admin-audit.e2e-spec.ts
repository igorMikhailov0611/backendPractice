import { randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

/**
 * Rbac doc 1.5: "rejected administrative operations with the result 400, 403, 404, 409, or 503"
 * are logged, each exactly once (plan Step 14, audit review). The interesting case is a 400 from
 * a pipe: it happens before the service, so only AdminAuditInterceptor can log it.
 */
describe('Admin audit of rejected requests (e2e, Step 14)', () => {
  let app: NestFastifyApplication;
  let admin: string;
  let plain: string;
  let lines: string[];

  beforeAll(async () => {
    app = await createE2eApp();
  });
  afterAll(async () => {
    await app.close();
  });

  const PASSWORD = 'correct horse 42';

  async function registerAndLogin(): Promise<{ id: string; token: string }> {
    const email = `audit-${randomUUID()}@example.com`;
    const reg = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email, password: PASSWORD },
    });
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: PASSWORD },
    });
    return {
      id: reg.json<{ id: string }>().id,
      token: login.cookies.find((c) => c.name === 'access_token')!.value,
    };
  }

  beforeEach(async () => {
    await resetDatabase(app);
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    });
    const a = await registerAndLogin();
    plain = (await registerAndLogin()).token;
    admin = a.token;
    await seedRbac(app, a.id);

    lines = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((m: unknown) => void lines.push(String(m)));
    }
  });
  afterEach(() => jest.restoreAllMocks());

  const call = (
    token: string,
    method: 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/admin/rbac${url}`,
      cookies: { access_token: token },
      payload,
    });

  const adminLines = () => lines.filter((l) => l.startsWith('rbac.admin '));

  it('POST with an invalid body (ValidationPipe, 400) → exactly one line, op=create result=400', async () => {
    const res = await call(admin, 'POST', '/roles', { name: '1-bad name' });

    expect(res.statusCode).toBe(400);
    expect(adminLines()).toEqual([
      expect.stringMatching(
        /^rbac\.admin actorUserId=\S+ op=create entity=role id=- version=- result=400$/,
      ),
    ]);
  });

  it('PUT with a non-UUID id (ParseUUIDPipe, 400) → one line, the raw id NOT logged', async () => {
    const res = await call(admin, 'PUT', '/grants/x%20result%3D200', {
      roleId: randomUUID(),
      permissionId: randomUUID(),
    });

    expect(res.statusCode).toBe(400);
    expect(adminLines()).toEqual([
      expect.stringContaining(
        'op=replace entity=grant id=- version=- result=400',
      ),
    ]);
    expect(lines.join('\n')).not.toContain('result=200');
  });

  it('a 409 from the service → still exactly one line (audited() wrote it, the interceptor skips it)', async () => {
    const res = await call(admin, 'POST', '/roles', { name: 'admin' });

    expect(res.statusCode).toBe(409);
    expect(adminLines()).toHaveLength(1);
    expect(adminLines()[0]).toContain(
      'op=create entity=role id=- version=- result=409',
    );
  });

  it('a 404 for an unknown user → one line with the (valid) id', async () => {
    const ghost = randomUUID();

    const res = await call(admin, 'PUT', `/users/${ghost}/roles`, {
      roleIds: [],
    });

    expect(res.statusCode).toBe(404);
    expect(adminLines()).toEqual([
      expect.stringContaining(
        `op=replace entity=user_roles id=${ghost} version=- result=404`,
      ),
    ]);
  });

  it('a non-admin (403 from PermissionGuard) → rbac.denied only, no rbac.admin line', async () => {
    const res = await call(plain, 'POST', '/roles', { name: 'x' });

    expect(res.statusCode).toBe(403);
    expect(adminLines()).toEqual([]);
    expect(lines.some((l) => l.startsWith('rbac.denied '))).toBe(true);
  });

  it('a successful write → its one success line, nothing from the interceptor', async () => {
    const res = await call(admin, 'POST', '/roles', { name: 'editor' });

    expect(res.statusCode).toBe(201);
    expect(adminLines()).toEqual([expect.stringContaining('result=201')]);
  });
});
