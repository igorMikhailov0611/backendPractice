import { Injectable } from '@nestjs/common';
import {
  HealthCheckResult,
  HealthCheckService,
  TypeOrmHealthIndicator,
} from '@nestjs/terminus';

import { DeletionHealthIndicator } from './indicators/deletion.health';
import { RbacHealthIndicator } from './indicators/rbac.health';
import { TransformationsHealthIndicator } from './indicators/transformations.health';

/** A DB that doesn't answer a `SELECT 1` within this time counts as down for readiness. */
const DB_PING_TIMEOUT_MS = 1000;

@Injectable()
export class HealthService {
  constructor(
    private readonly healthCheckService: HealthCheckService,
    private readonly db: TypeOrmHealthIndicator,
    private readonly rbac: RbacHealthIndicator,
    private readonly deletion: DeletionHealthIndicator,
    private readonly transformations: TransformationsHealthIndicator,
  ) {}

  getEmptyResponse(): HealthCheckResult {
    return {
      status: 'ok',
      details: {},
    };
  }

  /** Liveness: "is the process up". No dependencies, so a DB outage never gets the process restarted. */
  checkHealth() {
    return this.healthCheckService.check([]);
  }

  /**
   * Readiness (plan A6): may this process take traffic now? Throws ServiceUnavailableException
   * (→ 503) if any indicator is down. Terminus runs them in parallel and logs the details.
   */
  checkReadiness(): Promise<HealthCheckResult> {
    return this.healthCheckService.check([
      () => this.db.pingCheck('database', { timeout: DB_PING_TIMEOUT_MS }),
      () => this.rbac.routeDeclarations('route_declarations'),
      () => this.rbac.snapshot('rbac_snapshot'),
      () => this.deletion.erasers('deletion_erasers'),
      () => this.transformations.permissions('transformations_permission'),
    ]);
  }
}
