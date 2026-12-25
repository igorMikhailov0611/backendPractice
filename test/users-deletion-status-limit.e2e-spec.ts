// FIRST: sets DELETION_STATUS_RATE_LIMIT before './e2e/app' imports AppModule (see the module).
import { LOW_STATUS_LIMIT as LIMIT } from './e2e/low-status-limit';

import { randomBytes, randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createE2eApp, resetDatabase } from './e2e/app';

/**
 * Deletion doc 1.6: "The status endpoint allows 60 requests from one IP per minute. The next attempt
 * receives 429." The limit is read once, at startup, so this file boots its OWN app with a small limit
 * (set by `./e2e/low-status-limit`, imported first).
 */

describe('GET /users/{id}/deletion-status: per-IP limit (e2e, doc 1.6)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(app);
  });
  afterAll(async () => {
    await app.close();
  });

  /** The receipt branch: no session needed, so only the throttler and the receipt lookup run. */
  const status = (remoteAddress: string) =>
    app.inject({
      method: 'GET',
      url: `/users/${randomUUID()}/deletion-status`,
      remoteAddress,
      headers: { 'deletion-receipt': randomBytes(16).toString('hex') },
    });

  it('LIMIT requests per IP are answered; the next one → 429; another IP is unaffected', async () => {
    for (let n = 1; n <= LIMIT; n++) {
      // Unknown receipt: 404, and each one still counts (guessing receipts is what the limit slows).
      expect((await status('10.9.9.1')).statusCode).toBe(404);
    }

    const blocked = await status('10.9.9.1');
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ code: 'rate_limit_exceeded' });

    expect((await status('10.9.9.2')).statusCode).toBe(404);
  });
});
