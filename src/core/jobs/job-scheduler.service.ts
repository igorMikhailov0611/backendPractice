import { Injectable, Logger } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';

import { ConfigService } from '@/core/config/config.service';

/** What a periodic job returns: anything, ignored by the scheduler (tests read it from `tick()`). */
export type Tick = () => Promise<unknown>;

/**
 * Runs in-process background jobs on a fixed interval (update plan "Background runner").
 *
 * - `JOBS_ENABLED=false` (e2e) → nothing is scheduled; tests call each worker's `tick()` directly,
 *   so a job is never picked up halfway through an assertion.
 * - No overlap: if a run is still going when the timer fires again, that firing is skipped. Two runs of
 *   the same worker in ONE process would only race each other for the same rows.
 * - A failing run is logged and the timer keeps going: one bad pass (DB blip) must not stop cleanup.
 *
 * Intervals go through `SchedulerRegistry`, so ScheduleModule clears them on app shutdown.
 * Several instances may each run the same job: the workers' SQL (`FOR UPDATE SKIP LOCKED`,
 * `ON CONFLICT DO NOTHING`) makes that safe.
 */
@Injectable()
export class JobScheduler {
  private readonly logger = new Logger(JobScheduler.name);

  constructor(
    private readonly registry: SchedulerRegistry,
    private readonly config: ConfigService,
  ) {}

  /**
   * @param options.atStart also run once now. For long intervals: the timer first fires after a full
   * interval, so in a process that restarts more often than that it would never fire.
   * @returns whether the job was scheduled (false when jobs are disabled).
   */
  every(
    name: string,
    intervalMs: number,
    tick: Tick,
    { atStart = false }: { atStart?: boolean } = {},
  ): boolean {
    if (String(this.config.get('JOBS_ENABLED')) !== 'true') {
      return false;
    }

    let running = false;
    const run = async () => {
      if (running) return;
      running = true;
      try {
        await tick();
      } catch (error) {
        // The error name only: a driver message can carry a key, a URL or SQL parameters.
        this.logger.error(
          `job.failed name=${name} error=${(error as Error)?.name ?? 'unknown'}`,
        );
      } finally {
        running = false;
      }
    };

    this.registry.addInterval(
      name,
      setInterval(() => void run(), intervalMs),
    );
    this.logger.log(`job.scheduled name=${name} intervalMs=${intervalMs}`);
    if (atStart) void run(); // not awaited: the app does not wait for it to start serving
    return true;
  }
}
