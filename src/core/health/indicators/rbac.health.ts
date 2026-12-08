import { Injectable } from '@nestjs/common';
import {
  HealthIndicatorResult,
  HealthIndicatorService,
} from '@nestjs/terminus';

import { RbacService } from '@/modules/rbac/rbac.service';
import { RouteDeclarationsService } from '@/modules/rbac/route-declarations.service';

/**
 * The two authorization conditions of readiness (plan A6, authorization doc 1.3.2 + 1.4):
 *   - every route has a valid declaration (decided once at startup, never changes at runtime);
 *   - a current RBAC policy snapshot is in memory.
 *
 * Terminus custom indicators: each returns `up` or `down` under its own key. A `down` makes
 * HealthCheckService.check() throw 503. The keys and data only reach the server log, never the
 * public response (HealthController returns a minimal body).
 */
@Injectable()
export class RbacHealthIndicator {
  constructor(
    private readonly indicator: HealthIndicatorService,
    private readonly rbac: RbacService,
    private readonly routes: RouteDeclarationsService,
  ) {}

  /** Undeclared / invalid routes answer 503 at request time; readiness says so up front. */
  routeDeclarations(key: string): HealthIndicatorResult {
    const session = this.indicator.check(key);
    return this.routes.allValid ? session.up() : session.down();
  }

  /**
   * Is there a snapshot matching the CURRENT policy version? Runs the same version check + reload
   * as a protected request (one `SELECT version` per probe; a full reload only when it changed,
   * single-flight). Never throws.
   *
   * Not just the `isSnapshotLoaded` flag: an instance that is not ready gets no traffic from the
   * load balancer, so no protected request would ever trigger the reload. The probe is often the
   * ONLY request it receives, so the probe itself must be able to heal it. It also catches a
   * stale snapshot, which the flag cannot see.
   */
  async snapshot(key: string): Promise<HealthIndicatorResult> {
    const session = this.indicator.check(key);
    return (await this.rbac.refreshSnapshot()) ? session.up() : session.down();
  }
}
