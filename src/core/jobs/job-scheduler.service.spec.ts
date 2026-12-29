import { Logger } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';

import { ConfigService } from '@/core/config/config.service';

import { JobScheduler } from './job-scheduler.service';

describe('JobScheduler', () => {
  let registry: SchedulerRegistry;
  const scheduler = (enabled: string) =>
    new JobScheduler(registry, {
      get: () => enabled,
    } as unknown as ConfigService);

  beforeEach(() => {
    jest.useFakeTimers();
    registry = new SchedulerRegistry();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    for (const name of registry.getIntervals()) registry.deleteInterval(name);
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('JOBS_ENABLED=false → nothing is scheduled and the tick never runs', async () => {
    const tick = jest.fn().mockResolvedValue(undefined);

    expect(scheduler('false').every('cleanup', 1000, tick)).toBe(false);
    await jest.advanceTimersByTimeAsync(5000);

    expect(tick).not.toHaveBeenCalled();
    expect(registry.getIntervals()).toEqual([]);
  });

  it('enabled → runs on every interval, registered by name', async () => {
    const tick = jest.fn().mockResolvedValue(undefined);

    scheduler('true').every('cleanup', 1000, tick);
    await jest.advanceTimersByTimeAsync(3000);

    expect(tick).toHaveBeenCalledTimes(3);
    expect(registry.getIntervals()).toEqual(['cleanup']);
  });

  it('atStart → also runs at once, without overlapping the first interval', async () => {
    let finish!: () => void;
    const tick = jest.fn(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );

    scheduler('true').every('retention', 1000, tick, { atStart: true });
    expect(tick).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(tick).toHaveBeenCalledTimes(1); // the first run is still going

    finish();
    await jest.advanceTimersByTimeAsync(1000);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('atStart with JOBS_ENABLED=false → does not run either', () => {
    const tick = jest.fn();
    scheduler('false').every('retention', 1000, tick, { atStart: true });
    expect(tick).not.toHaveBeenCalled();
  });

  it('a run still in progress → the next firing is skipped (no overlap)', async () => {
    let finish!: () => void;
    const tick = jest.fn(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );

    scheduler('true').every('cleanup', 1000, tick);
    await jest.advanceTimersByTimeAsync(3500);
    expect(tick).toHaveBeenCalledTimes(1);

    finish();
    await jest.advanceTimersByTimeAsync(1000);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('a failing run is logged by error NAME and the timer keeps going', async () => {
    const error = jest.spyOn(Logger.prototype, 'error');
    const tick = jest
      .fn()
      .mockRejectedValueOnce(new TypeError('secret detail'))
      .mockResolvedValue(undefined);

    scheduler('true').every('cleanup', 1000, tick);
    await jest.advanceTimersByTimeAsync(2000);

    expect(tick).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(
      'job.failed name=cleanup error=TypeError',
    );
  });
});
