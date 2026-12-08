import { Injectable } from '@nestjs/common';
import { ConfigService as NestConfigService } from '@nestjs/config';

import { Config } from './config.types';

@Injectable()
export class ConfigService extends NestConfigService {
  get<T extends keyof Config>(key: T): string {
    // Nest's get() is typed `any`; take it as `unknown` so the one cast below is the only claim.
    const value: unknown = super.get(key);
    return value as string;
  }
}
