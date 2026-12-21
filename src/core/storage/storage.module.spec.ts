import { resolve } from 'node:path';

import type { ConfigService } from '@/core/config/config.service';

import { LocalStorageAdapter } from './local-storage.adapter';
import { S3StorageAdapter } from './s3-storage.adapter';
import { createStorageAdapter } from './storage.module';

const config = (env: Record<string, string>) =>
  ({ get: (key: string) => env[key] }) as unknown as ConfigService;

describe('createStorageAdapter', () => {
  it.each(['development', 'test'])(
    'NODE_ENV=%s → LocalStorageAdapter',
    (nodeEnv) => {
      const adapter = createStorageAdapter(
        config({ NODE_ENV: nodeEnv, STORAGE_LOCAL_ROOT: './storage' }),
      );

      expect(adapter).toBeInstanceOf(LocalStorageAdapter);
    },
  );

  it('resolves a relative root against the working directory once, at startup', () => {
    const adapter = createStorageAdapter(
      config({ NODE_ENV: 'development', STORAGE_LOCAL_ROOT: './storage' }),
    );

    expect((adapter as unknown as { root: string }).root).toBe(
      resolve('./storage'),
    );
  });

  it('STORAGE_DRIVER=s3 → S3StorageAdapter on the configured bucket (also in production)', () => {
    const adapter = createStorageAdapter(
      config({
        NODE_ENV: 'production',
        STORAGE_DRIVER: 's3',
        S3_BUCKET: 'photos',
        S3_REGION: 'us-east-1',
      }),
    );

    expect(adapter).toBeInstanceOf(S3StorageAdapter);
    expect((adapter as unknown as { bucket: string }).bucket).toBe('photos');
  });

  it('NODE_ENV=production + local → refuses to start, even if config validation let it through', () => {
    expect(() =>
      createStorageAdapter(
        config({ NODE_ENV: 'production', STORAGE_LOCAL_ROOT: './storage' }),
      ),
    ).toThrow(/not allowed when NODE_ENV=production/);
  });
});
