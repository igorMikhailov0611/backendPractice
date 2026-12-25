import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';

import { JobScheduler } from './job-scheduler.service';

/**
 * In-process background jobs (`@nestjs/schedule`). Import it where a worker registers itself and
 * inject `JobScheduler`. `forRoot()` is idempotent across importers.
 */
@Module({
  imports: [ScheduleModule.forRoot()],
  providers: [JobScheduler],
  exports: [JobScheduler],
})
export class JobsModule {}
