import { Module } from '@nestjs/common';
import { resolve } from 'node:path';

import { ConfigService } from '@/core/config/config.service';

import { LocalStorageAdapter } from './local-storage.adapter';
import { createS3Client, S3StorageAdapter } from './s3-storage.adapter';
import { StorageAdapter } from './storage.adapter';

/**
 * Picks the storage implementation at startup from STORAGE_DRIVER. Throwing here stops the boot:
 * Nest builds every provider before it listens, so a misconfigured storage can never serve a request.
 *
 * Joi already refuses `local` in production; the check below is a second layer, so a future config
 * change (a new default, a relaxed rule) can't quietly put single-instance storage into production.
 * Local disk only works for ONE instance (spec §1): a second one would not see the first one's files.
 */
export function createStorageAdapter(config: ConfigService): StorageAdapter {
  if (config.get('STORAGE_DRIVER') === 's3') {
    return new S3StorageAdapter(
      createS3Client(config),
      config.get('S3_BUCKET'),
    );
  }

  if (config.get('NODE_ENV') === 'production') {
    throw new Error(
      'Local photo storage is not allowed when NODE_ENV=production: it only works for one instance. ' +
        'Set STORAGE_DRIVER=s3.',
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
