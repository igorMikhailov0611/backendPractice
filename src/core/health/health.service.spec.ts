import { ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { HealthCheckService, TypeOrmHealthIndicator } from '@nestjs/terminus';

import { HealthService } from './health.service';
import { DeletionHealthIndicator } from './indicators/deletion.health';
import { RbacHealthIndicator } from './indicators/rbac.health';
import { TransformationsHealthIndicator } from './indicators/transformations.health';

describe('HealthService', () => {
  let service: HealthService;
  const healthCheckService = { check: jest.fn() };
  const db = { pingCheck: jest.fn() };
  const rbac = { routeDeclarations: jest.fn(), snapshot: jest.fn() };
  const deletion = { erasers: jest.fn() };
  const transformations = { permissions: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        HealthService,
        { provide: HealthCheckService, useValue: healthCheckService },
        { provide: TypeOrmHealthIndicator, useValue: db },
        { provide: RbacHealthIndicator, useValue: rbac },
        { provide: DeletionHealthIndicator, useValue: deletion },
        { provide: TransformationsHealthIndicator, useValue: transformations },
      ],
    }).compile();

    service = module.get(HealthService);
  });

  it('returns an "ok" response with no details when checks are skipped', () => {
    expect(service.getEmptyResponse()).toEqual({ status: 'ok', details: {} });
  });

  it('delegates to terminus HealthCheckService', async () => {
    const result = { status: 'ok', details: {} };
    healthCheckService.check.mockResolvedValue(result);

    await expect(service.checkHealth()).resolves.toBe(result);
    expect(healthCheckService.check).toHaveBeenCalledWith([]);
  });

  it('liveness runs NO dependency checks (a DB outage must not restart the process)', async () => {
    healthCheckService.check.mockResolvedValue({ status: 'ok' });

    await service.checkHealth();

    expect(db.pingCheck).not.toHaveBeenCalled();
    expect(rbac.snapshot).not.toHaveBeenCalled();
  });

  it('readiness runs the DB ping, route declarations, snapshot, eraser and permission indicators', async () => {
    healthCheckService.check.mockImplementation((checks: (() => unknown)[]) =>
      Promise.all(checks.map((c) => c())),
    );
    db.pingCheck.mockResolvedValue({ database: { status: 'up' } });
    rbac.routeDeclarations.mockReturnValue({});
    rbac.snapshot.mockResolvedValue({});
    deletion.erasers.mockReturnValue({});
    transformations.permissions.mockResolvedValue({});

    await service.checkReadiness();

    expect(db.pingCheck).toHaveBeenCalledWith('database', { timeout: 1000 });
    expect(rbac.routeDeclarations).toHaveBeenCalledWith('route_declarations');
    expect(rbac.snapshot).toHaveBeenCalledWith('rbac_snapshot');
    expect(deletion.erasers).toHaveBeenCalledWith('deletion_erasers');
    expect(transformations.permissions).toHaveBeenCalledWith(
      'transformations_permission',
    );
  });

  it('readiness propagates the 503 Terminus throws when an indicator is down', async () => {
    const down = new ServiceUnavailableException({ status: 'error' });
    healthCheckService.check.mockRejectedValue(down);

    await expect(service.checkReadiness()).rejects.toBe(down);
  });
});
