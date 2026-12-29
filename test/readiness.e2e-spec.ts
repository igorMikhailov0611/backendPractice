import { randomUUID } from 'node:crypto';

import { Controller, Get } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { PolicyLoader } from '@/modules/rbac/policy-loader.service';
import { RbacService } from '@/modules/rbac/rbac.service';

import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';

import { createE2eApp, resetDatabase } from './e2e/app';

/**
 * `GET /health/ready` (plan Step 13, A6): 200 only when the DB answers, every route is declared
 * and a current RBAC snapshot is loaded. The body never names a dependency.
 */
describe('GET /health/ready (e2e, RBAC Step 13)', () => {
  const ready = (app: NestFastifyApplication) =>
    app.inject({ method: 'GET', url: '/health/ready' });

  describe('a correctly declared app', () => {
    let app: NestFastifyApplication;

    beforeAll(async () => {
      app = await createE2eApp();
    });
    afterAll(async () => {
      await app.close();
    });
    beforeEach(async () => {
      await resetDatabase(app);
      // Readiness needs the `transformations` permission, and its seed needs the role `user`.
      await app
        .get(DataSource)
        .query(`INSERT INTO roles (name) VALUES ('user')`);
      await app.get(TransformationPermissionSeeder).run();
    });
    afterEach(() => jest.restoreAllMocks());

    /** A committed policy change, as every admin write makes. */
    const bumpVersion = async (): Promise<void> => {
      await app
        .get(DataSource)
        .query(
          'UPDATE rbac_policy_state SET version = version + 1 WHERE id = 1',
        );
    };

    it('ready → 200 { status: "ok" } and nothing else', async () => {
      const res = await ready(app);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok' });
    });

    it('public: no cookie needed', async () => {
      expect((await ready(app)).statusCode).toBe(200);
    });

    it('snapshot load fails → 503 service_unavailable, no dependency named', async () => {
      // A committed policy change (new version) whose reload then fails.
      jest
        .spyOn(app.get(PolicyLoader), 'load')
        .mockRejectedValue(new Error('db down'));
      await bumpVersion();
      // The next access check sees the new version, the reload fails, the snapshot is dropped
      // (what a protected request with a valid session would trigger).
      await expect(
        app.get(RbacService).authorize(randomUUID(), 'users', 'read'),
      ).rejects.toMatchObject({ code: 'authorization_unavailable' });

      const res = await ready(app);

      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({
        statusCode: 503,
        code: 'service_unavailable',
      });
      expect(res.body).not.toMatch(/rbac|snapshot|database|route/i);
    });

    it('a stale snapshot is caught by the probe itself, no protected request needed', async () => {
      const rbac = app.get(RbacService);
      expect((await ready(app)).statusCode).toBe(200);
      expect(rbac.isSnapshotLoaded).toBe(true);

      jest
        .spyOn(app.get(PolicyLoader), 'load')
        .mockRejectedValue(new Error('db down'));
      await bumpVersion();

      // The old snapshot is still in memory, but it is no longer the current policy.
      expect((await ready(app)).statusCode).toBe(503);
      expect(rbac.isSnapshotLoaded).toBe(false);
    });

    it('recovers on its own: 503 → 200 once the policy loads again, with no other request', async () => {
      const load = jest
        .spyOn(app.get(PolicyLoader), 'load')
        .mockRejectedValue(new Error('db down'));
      await bumpVersion();
      expect((await ready(app)).statusCode).toBe(503);
      // Still down on a repeat probe: a failure doesn't flip to "ok" by itself.
      expect((await ready(app)).statusCode).toBe(503);

      // The DB is back. Nothing but the load balancer's probe reaches this instance.
      load.mockRestore();

      const res = await ready(app);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok' });
      expect(app.get(RbacService).isSnapshotLoaded).toBe(true);
    });
  });

  describe('an app with an undeclared route', () => {
    @Controller('e2e-readiness')
    class UndeclaredProbeController {
      /** No @Public(), no @RequirePermission. */
      @Get()
      undeclared(): string {
        return 'reached';
      }
    }

    let app: NestFastifyApplication;

    beforeAll(async () => {
      app = await createE2eApp({ controllers: [UndeclaredProbeController] });
    });
    afterAll(async () => {
      await app.close();
    });

    it('→ 503, even though the DB and the snapshot are fine', async () => {
      const res = await ready(app);

      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'service_unavailable' });
    });
  });
});
