import { HealthIndicatorService } from '@nestjs/terminus';

import type { EraserRegistry } from '@/modules/users/deletion/eraser-registry';

import { DeletionHealthIndicator } from './deletion.health';

describe('DeletionHealthIndicator', () => {
  const indicator = new HealthIndicatorService();
  const make = (registry: Partial<EraserRegistry>) =>
    new DeletionHealthIndicator(indicator, registry as EraserRegistry);

  it('up when every required eraser is registered', () => {
    expect(make({ ready: true, missing: [] }).erasers('erasers')).toEqual({
      erasers: { status: 'up' },
    });
  });

  it('down, naming the missing erasers, otherwise', () => {
    expect(
      make({ ready: false, missing: ['profile_photo'] }).erasers('erasers'),
    ).toEqual({ erasers: { status: 'down', missing: ['profile_photo'] } });
  });
});
