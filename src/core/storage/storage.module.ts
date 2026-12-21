import { Module } from '@nestjs/common';
import { resolve } from 'node:path';

import { ConfigService } from '@/core/config/config.service';

import { LocalStorageAdapter } from './local-storage.adapter';
import { StorageAdapter } from './storage.adapter';

/**
 * Picks the storage implementation at startup. Throwing here stops the boot: Nest builds every
 * provider before it listens, so a misconfigured storage can never serve a single request.
 *
 * Local disk only works for ONE instance (spec §1, viewing doc "production uses S3-compatible
 * storage"): a second instance would not see the first one's files. Until the S3 adapter exists
 * (plan Step 10), production has no allowed driver, so it refuses to start.
 */
export function createStorageAdapter(config: ConfigService): StorageAdapter {
  if (config.get('NODE_ENV') === 'production') {
    throw new Error(
      'Local photo storage is not allowed when NODE_ENV=production: it only works for one instance. ' +
        'Configure S3-compatible storage.',
    );
  }
  // resolve(): a relative root is fixed against the working directory ONCE, at startup, so a later
  // process.chdir() cannot move the storage. resolveKey() also needs an absolute root.
  return new LocalStorageAdapter(resolve(config.get('STORAGE_LOCAL_ROOT')));
}

/**
 * The photo storage boundary (viewing plan "Storage boundary"). Import this module where photos
 * are read or deleted, and inject `StorageAdapter`, never a concrete adapter.
 */
@Module({
  providers: [
    {
      provide: StorageAdapter,
      inject: [ConfigService],
      useFactory: createStorageAdapter,
    },
  ],
  exports: [StorageAdapter],
})
export class StorageModule {}
