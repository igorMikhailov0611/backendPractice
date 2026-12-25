import { Inject, Injectable } from '@nestjs/common';

import {
  REQUIRED_ERASERS,
  USER_DATA_ERASERS,
  type UserDataEraser,
} from './user-data-eraser';

/**
 * The erasers the worker runs, in registration order, plus the readiness rule "every module that stores
 * user data has an eraser" (deletion doc 1.6, plan "Config": readiness).
 */
@Injectable()
export class EraserRegistry {
  constructor(
    @Inject(USER_DATA_ERASERS) readonly erasers: readonly UserDataEraser[],
  ) {}

  /** Required names with no registered eraser. Empty = ready. */
  get missing(): string[] {
    const names = new Set(this.erasers.map((eraser) => eraser.name));
    return REQUIRED_ERASERS.filter((name) => !names.has(name));
  }

  get ready(): boolean {
    return this.erasers.length > 0 && this.missing.length === 0;
  }
}
