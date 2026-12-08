import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';

import { RbacModule } from '@/modules/rbac/rbac.module';

import { HealthController } from './health.controller';
import { HealthService } from './health.service';
import { RbacHealthIndicator } from './indicators/rbac.health';

/**
 * Liveness (`GET /health`) and readiness (`GET /health/ready`).
 * Imports RbacModule only to READ its state (snapshot, route declarations); RBAC never imports this.
 */
@Module({
  imports: [TerminusModule, RbacModule],
  controllers: [HealthController],
  providers: [HealthService, RbacHealthIndicator],
})
export class HealthModule {}
