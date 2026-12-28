import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';

import { RbacModule } from '@/modules/rbac/rbac.module';
import { TransformationPermissionsModule } from '@/modules/transformations/permissions/transformation-permissions.module';
import { UsersModule } from '@/modules/users/users.module';

import { HealthController } from './health.controller';
import { HealthService } from './health.service';
import { DeletionHealthIndicator } from './indicators/deletion.health';
import { RbacHealthIndicator } from './indicators/rbac.health';
import { TransformationsHealthIndicator } from './indicators/transformations.health';

/**
 * Liveness (`GET /health`) and readiness (`GET /health/ready`).
 * Imports feature modules only for their state (snapshot, route declarations, eraser registry,
 * permission seed); none of them imports this.
 */
@Module({
  imports: [
    TerminusModule,
    RbacModule,
    UsersModule,
    TransformationPermissionsModule,
  ],
  controllers: [HealthController],
  providers: [
    HealthService,
    RbacHealthIndicator,
    DeletionHealthIndicator,
    TransformationsHealthIndicator,
  ],
})
export class HealthModule {}
