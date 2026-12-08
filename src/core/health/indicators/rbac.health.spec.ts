import { Test } from '@nestjs/testing';
import { HealthIndicatorService } from '@nestjs/terminus';

import { RbacService } from '@/modules/rbac/rbac.service';
import { RouteDeclarationsService } from '@/modules/rbac/route-declarations.service';

import { RbacHealthIndicator } from './rbac.health';

describe('RbacHealthIndicator', () => {
  let indicator: RbacHealthIndicator;
  const rbac = { isSnapshotLoaded: false, refreshSnapshot: jest.fn() };
  const routes = { allValid: true };

  beforeEach(async () => {
    jest.resetAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        RbacHealthIndicator,
        // The real one: it only builds `{ [key]: { status } }` objects.
        HealthIndicatorService,
        { provide: RbacService, useValue: rbac },
        { provide: RouteDeclarationsService, useValue: routes },
      ],
    }).compile();
    indicator = moduleRef.get(RbacHealthIndicator);
  });

  describe('routeDeclarations', () => {
    it('every route declared → up', () => {
      routes.allValid = true;
      expect(indicator.routeDeclarations('routes')).toEqual({
        routes: { status: 'up' },
      });
    });

    it('a missing or invalid declaration → down', () => {
      routes.allValid = false;
      expect(indicator.routeDeclarations('routes')).toEqual({
        routes: { status: 'down' },
      });
    });
  });

  describe('snapshot', () => {
    it('a current snapshot → up', async () => {
      rbac.isSnapshotLoaded = true;
      rbac.refreshSnapshot.mockResolvedValue(true);

      await expect(indicator.snapshot('rbac')).resolves.toMatchObject({
        rbac: { status: 'up' },
      });
    });

    it('no snapshot and the policy cannot be loaded → down', async () => {
      rbac.isSnapshotLoaded = false;
      rbac.refreshSnapshot.mockResolvedValue(false);

      await expect(indicator.snapshot('rbac')).resolves.toMatchObject({
        rbac: { status: 'down' },
      });
    });

    it('no snapshot, but the reload succeeds now → up (the probe heals the instance)', async () => {
      rbac.isSnapshotLoaded = false;
      rbac.refreshSnapshot.mockResolvedValue(true);

      await expect(indicator.snapshot('rbac')).resolves.toMatchObject({
        rbac: { status: 'up' },
      });
      expect(rbac.refreshSnapshot).toHaveBeenCalledTimes(1);
    });

    it('a snapshot in memory, but the policy version cannot be confirmed → down', async () => {
      rbac.isSnapshotLoaded = true;
      rbac.refreshSnapshot.mockResolvedValue(false);

      await expect(indicator.snapshot('rbac')).resolves.toMatchObject({
        rbac: { status: 'down' },
      });
    });

    it('never throws (a throw would become a 500 instead of a clean "down")', async () => {
      rbac.isSnapshotLoaded = false;
      rbac.refreshSnapshot.mockResolvedValue(false);

      await expect(indicator.snapshot('rbac')).resolves.toBeDefined();
    });
  });
});
