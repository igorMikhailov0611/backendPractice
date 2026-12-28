import { Injectable } from '@nestjs/common';
import {
  HealthIndicatorResult,
  HealthIndicatorService,
} from '@nestjs/terminus';

import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';

/**
 * Common doc 1.1: "If the `user` role is missing, the module does not pass readiness." Down until the
 * `transformations` permission has been created. Like the RBAC snapshot, the probe itself retries: an
 * instance that is not ready receives no other traffic that could heal it.
 */
@Injectable()
export class TransformationsHealthIndicator {
  constructor(
    private readonly indicator: HealthIndicatorService,
    private readonly seeder: TransformationPermissionSeeder,
  ) {}

  async permissions(key: string): Promise<HealthIndicatorResult> {
    const session = this.indicator.check(key);
    return (await this.seeder.ensureReady()) ? session.up() : session.down();
  }
}
