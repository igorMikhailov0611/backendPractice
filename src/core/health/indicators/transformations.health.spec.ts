import { HealthIndicatorService } from '@nestjs/terminus';

import type { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';

import { TransformationsHealthIndicator } from './transformations.health';

describe('TransformationsHealthIndicator', () => {
  it.each([
    [true, 'up'],
    [false, 'down'],
  ])('permission present: %s → %s', async (present, status) => {
    const seeder = { ensureReady: jest.fn().mockResolvedValue(present) };
    const indicator = new TransformationsHealthIndicator(
      new HealthIndicatorService(),
      seeder as unknown as TransformationPermissionSeeder,
    );

    await expect(indicator.permissions('seed')).resolves.toEqual({
      seed: { status },
    });
  });
});
