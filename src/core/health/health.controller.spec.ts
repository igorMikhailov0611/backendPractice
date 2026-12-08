import { ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';

import { HealthController } from './health.controller';
import { HealthService } from './health.service';
import { ConfigService } from '@/core/config/config.service';

describe('HealthController', () => {
  let controller: HealthController;
  const healthService = {
    getEmptyResponse: jest.fn(),
    checkHealth: jest.fn(),
    checkReadiness: jest.fn(),
  };
  const configService = { get: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        { provide: HealthService, useValue: healthService },
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    controller = module.get(HealthController);
  });

  it('runs real checks when HEALTH_CHECK_ENABLED is "true"', async () => {
    configService.get.mockReturnValue('true');
    healthService.checkHealth.mockResolvedValue('checked');

    await expect(controller.check()).resolves.toBe('checked');
    expect(healthService.getEmptyResponse).not.toHaveBeenCalled();
  });

  it('returns the empty response when HEALTH_CHECK_ENABLED is not "true"', async () => {
    configService.get.mockReturnValue('false');
    healthService.getEmptyResponse.mockReturnValue('empty');

    await expect(controller.check()).resolves.toBe('empty');
    expect(healthService.checkHealth).not.toHaveBeenCalled();
  });

  describe('ready', () => {
    it('all indicators up → { status: "ok" } only, no dependency details', async () => {
      healthService.checkReadiness.mockResolvedValue({
        status: 'ok',
        info: { database: { status: 'up' } },
        details: { database: { status: 'up' } },
      });

      await expect(controller.ready()).resolves.toEqual({ status: 'ok' });
    });

    it('runs the real checks even when HEALTH_CHECK_ENABLED is "false"', async () => {
      configService.get.mockReturnValue('false');
      healthService.checkReadiness.mockResolvedValue({ status: 'ok' });

      await controller.ready();

      expect(healthService.checkReadiness).toHaveBeenCalled();
    });

    it('an indicator down → the 503 propagates (the global filter shapes the body)', async () => {
      const down = new ServiceUnavailableException();
      healthService.checkReadiness.mockRejectedValue(down);

      await expect(controller.ready()).rejects.toBe(down);
    });
  });
});
