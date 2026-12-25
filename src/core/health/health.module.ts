import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';

import { RbacModule } from '@/modules/rbac/rbac.module';
import { UsersModule } from '@/modules/users/users.module';

import { HealthController } from './health.controller';
import { HealthService } from './health.service';
import { DeletionHealthIndicator } from './indicators/deletion.health';
import { RbacHealthIndicator } from './indicators/rbac.health';

/**
 * Liveness (`GET /health`) and readiness (`GET /health/ready`).
 * Imports RbacModule and UsersModule only to READ their state (snapshot, route declarations, eraser
 * registry); neither imports this.
 */
@Module({
  imports: [TerminusModule, RbacModule, UsersModule],
  controllers: [HealthController],
  providers: [HealthService, RbacHealthIndicator, DeletionHealthIndicator],
})
export class HealthModule {}
