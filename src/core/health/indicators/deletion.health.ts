import { Injectable } from '@nestjs/common';
import {
  HealthIndicatorResult,
  HealthIndicatorService,
} from '@nestjs/terminus';

import { EraserRegistry } from '@/modules/users/deletion/eraser-registry';

/**
 * Deletion doc 1.6: "Readiness does not pass if a module stores user data and has no eraser."
 * Without it, an accepted deletion could finish while some module still holds that user's data.
 * The registry is fixed at startup, so this never flips at runtime; it catches a wiring mistake
 * (e.g. Part 2 adding a module that stores files but forgetting its eraser) before traffic arrives.
 */
@Injectable()
export class DeletionHealthIndicator {
  constructor(
    private readonly indicator: HealthIndicatorService,
    private readonly registry: EraserRegistry,
  ) {}

  erasers(key: string): HealthIndicatorResult {
    const session = this.indicator.check(key);
    // Names only (never user data); the details reach the server log, not the public response.
    return this.registry.ready
      ? session.up()
      : session.down({ missing: this.registry.missing });
  }
}
