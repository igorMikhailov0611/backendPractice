import { randomUUID } from 'node:crypto';

import { Controller, Get } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';
import { RbacBootstrapService } from '@/modules/rbac/rbac-bootstrap.service';
import { RoleAssignment } from '@/modules/rbac/role-assignment.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { latestEmailTo, otpFrom } from './e2e/mailpit';

/** `users@read` is the signature grant of the seeded `user` role. */
@Controller('e2e-default-role-probe')
class DefaultRoleProbeController {
  @Get()
  @RequirePermission('users', 'read')
  probe(): string {
    return 'reached';
  }
}

describe('Default `user` role on activation (e2e, plan Step 6)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;

  beforeAll(async () => {
    app = await createE2eApp({ controllers: [DefaultRoleProbeController] });
    db = app.get(DataSource);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => resetDatabase(app));
  afterEach(() => jest.restoreAllMocks());

  const PASSWORD = 'correct horse 42';
  const newEmail = (tag: string) => `${tag}-${randomUUID()}@example.com`;

  const withConfirmation = (enabled: boolean) =>
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: String(enabled),
      REGISTRATION_CONFIRMATION_METHOD: 'otp',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    });

  const register = (email: string) =>
    app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email, password: PASSWORD },
    });

  const roleNamesOf = async (email: string): Promise<string[]> => {
    const rows = await db.query<{ name: string }[]>(
      `SELECT r.name FROM users u
         JOIN user_roles ur ON ur.user_id = u.id
         JOIN roles r ON r.id = ur.role_id
       WHERE u.email = $1 ORDER BY r.name`,
      [email],
    );
    return rows.map((row) => row.name);
  };
  const version = async (): Promise<number> => {
    const [row] = await db.query<{ version: string }[]>(
      'SELECT version FROM rbac_policy_state WHERE id = 1',
    );
    return Number(row.version);
  };

  /** An admin registered before the seed, then the bootstrap (Step 5) with that admin. */
  async function bootstrap(): Promise<void> {
    withConfirmation(false);
    const admin = await register(newEmail('admin'));
    expect(admin.statusCode).toBe(201);
    overrideConfig(app, {
      RBAC_BOOTSTRAP_ADMIN_USER_ID: admin.json<{ id: string }>().id,
    });
    await expect(app.get(RbacBootstrapService).run()).resolves.toMatchObject({
      run: true,
    });
    jest.restoreAllMocks();
  }

  describe('before the bootstrap (role `user` does not exist yet)', () => {
    it('registration still succeeds; no role, version unchanged', async () => {
      withConfirmation(false);
      const email = newEmail('early');
      const before = await version();

      expect((await register(email)).statusCode).toBe(201);

      expect(await roleNamesOf(email)).toEqual([]);
      expect(await version()).toBe(before);
    });
  });

  describe('after the bootstrap', () => {
    beforeEach(() => bootstrap());

    it('confirmation OFF → `user` role in the same request, version bumped once', async () => {
      withConfirmation(false);
      const email = newEmail('off');
      const before = await version();

      expect((await register(email)).statusCode).toBe(201);

      expect(await roleNamesOf(email)).toEqual(['user']);
      expect(await version()).toBe(before + 1);
    });

    it('the new user is allowed users@read on their very first request', async () => {
      withConfirmation(false);
      const email = newEmail('first');
      await register(email);
      const login = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email, password: PASSWORD },
      });
      expect(login.statusCode).toBe(204);

      const res = await app.inject({
        method: 'GET',
        url: '/e2e-default-role-probe',
        cookies: {
          access_token: login.cookies.find((c) => c.name === 'access_token')!
            .value,
        },
      });

      expect(res.statusCode).toBe(200);
    });

    it('confirmation ON → no role while pending, none after a wrong code, `user` after confirm', async () => {
      withConfirmation(true);
      const email = newEmail('on');

      const registered = await register(email);
      expect(registered.statusCode).toBe(202);
      const { attemptId } = registered.json<{ attemptId: string }>();
      expect(await roleNamesOf(email)).toEqual([]);

      const code = otpFrom(await latestEmailTo(email));
      const wrong = await app.inject({
        method: 'POST',
        url: '/auth/register/confirm',
        payload: { attemptId, code: code === '000000' ? '111111' : '000000' },
      });
      expect(wrong.statusCode).toBe(400);
      expect(await roleNamesOf(email)).toEqual([]);

      const ok = await app.inject({
        method: 'POST',
        url: '/auth/register/confirm',
        payload: { attemptId, code },
      });
      expect(ok.statusCode).toBe(200);
      expect(await roleNamesOf(email)).toEqual(['user']);
    });

    it('parallel registrations all get the role (the policy row lock serializes, no deadlock)', async () => {
      withConfirmation(false);
      const emails = Array.from({ length: 5 }, () => newEmail('parallel'));

      const results = await Promise.all(emails.map((email) => register(email)));

      expect(results.map((r) => r.statusCode)).toEqual([
        201, 201, 201, 201, 201,
      ]);
      for (const email of emails) {
        expect(await roleNamesOf(email)).toEqual(['user']);
      }
    });
  });

  it('assignDefaultRole outside a transaction is refused (Propagation.MANDATORY)', async () => {
    await expect(
      app.get(RoleAssignment).assignDefaultRole(randomUUID()),
    ).rejects.toThrow(/MANDATORY/);
  });
});
