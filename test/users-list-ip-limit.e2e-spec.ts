// FIRST: sets USER_LIST_RATE_LIMIT_IP before './e2e/app' imports AppModule (see the module).
import { LOW_USER_LIST_IP_LIMIT as LIMIT } from './e2e/low-user-list-ip-limit';

import { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createE2eApp, resetDatabase } from './e2e/app';

/**
 * Listing doc 1.6: "at most … 120 requests per IP per minute. The first limit that is exceeded
 * receives 429." The per-IP limit is read once at boot, so this file starts its OWN app with a small
 * limit (set by `./e2e/low-user-list-ip-limit`, imported first).
 */
describe('GET /admin/users: per-IP limit (e2e, listing doc 1.6)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(app);
  });
  afterAll(async () => {
    await app.close();
  });

  /** No session: the per-IP throttler is global and runs BEFORE the access check. */
  const anonymous = (remoteAddress: string) =>
    app.inject({ method: 'GET', url: '/admin/users', remoteAddress });

  it('LIMIT requests per IP pass the throttler (401); the next → 429; another IP is unaffected', async () => {
    for (let n = 1; n <= LIMIT; n++) {
      expect((await anonymous('10.8.8.1')).statusCode).toBe(401);
    }

    const blocked = await anonymous('10.8.8.1');
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ code: 'rate_limit_exceeded' });

    expect((await anonymous('10.8.8.2')).statusCode).toBe(401);
  });

  it('does not apply to other routes', async () => {
    for (let n = 0; n <= LIMIT + 1; n++) {
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/health',
            remoteAddress: '10.8.8.3',
          })
        ).statusCode,
      ).toBe(200);
    }
  });
});
