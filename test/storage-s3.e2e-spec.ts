import {
  CreateBucketCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { Logger } from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';
import {
  createS3Client,
  S3StorageAdapter,
} from '@/core/storage/s3-storage.adapter';
import { describeStorageAdapterContract } from '@/core/storage/storage-adapter.contract';

/**
 * The S3 driver against a REAL S3-compatible store (viewing plan Step 10): the SeaweedFS container
 * from docker-compose, with the S3_* keys from .env. Not mocked: this is what proves our reading of
 * the SDK (error names, the body stream, ContentLength) matches what a store really sends.
 *
 * Own bucket `<S3_BUCKET>-e2e`, like the `_test` database: the run never touches dev photos.
 * No skip when the store is down: a silently skipped suite would look like a passing one.
 */
const env = (overrides: Record<string, string | undefined> = {}) => {
  const values: Record<string, string | undefined> = {
    S3_REGION: process.env.S3_REGION ?? 'us-east-1',
    S3_ENDPOINT: process.env.S3_ENDPOINT,
    S3_FORCE_PATH_STYLE: process.env.S3_FORCE_PATH_STYLE ?? 'true',
    S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
    S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
    ...overrides,
  };
  return { get: (key: string) => values[key] } as unknown as ConfigService;
};

const BUCKET = `${process.env.S3_BUCKET ?? 'photos'}-e2e`;

let client: S3Client;

beforeAll(async () => {
  if (!process.env.S3_ENDPOINT || !process.env.S3_ACCESS_KEY_ID) {
    throw new Error(
      'S3_ENDPOINT and S3_ACCESS_KEY_ID must be set in .env (see .env.example), and the store running ' +
        '(docker compose up -d)',
    );
  }
  client = createS3Client(env());
  // docker compose creates it on startup; this makes the suite work against any store too.
  await client
    .send(new CreateBucketCommand({ Bucket: BUCKET }))
    .catch((error: { name?: string }) => {
      if (
        error.name !== 'BucketAlreadyOwnedByYou' &&
        error.name !== 'BucketAlreadyExists'
      ) {
        throw error;
      }
    });
});

afterAll(() => client?.destroy());

describeStorageAdapterContract('s3', () => {
  const written: string[] = [];
  return Promise.resolve({
    adapter: new S3StorageAdapter(client, BUCKET),
    put: async (key: string, bytes: Buffer) => {
      await client.send(
        new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: bytes }),
      );
      written.push(key);
    },
    cleanup: async () => {
      await Promise.all(
        written.map((key) =>
          client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key })),
        ),
      );
    },
  });
});

/**
 * What a broken store or a broken configuration looks like through the real SDK. Each one must be
 * `unavailable` (503 `storage.unavailable`), never `not_found` (which would raise the
 * "photo_inconsistent" alarm, blaming the data for an infrastructure problem).
 */
describe('S3 driver: real failures → unavailable', () => {
  let logs: string[];

  beforeEach(() => {
    logs = [];
    jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation((m: string) => void logs.push(m));
  });
  afterEach(() => jest.restoreAllMocks());

  const readWith = async (config: ConfigService, bucket = BUCKET) => {
    const other = createS3Client(config);
    try {
      return await new S3StorageAdapter(other, bucket).read('any/key.webp');
    } finally {
      other.destroy();
    }
  };

  it('a wrong secret → unavailable (SignatureDoesNotMatch), the secret is not logged', async () => {
    const result = await readWith(
      env({ S3_SECRET_ACCESS_KEY: 'wrong-secret-wrong-secret' }),
    );

    expect(result).toEqual({ status: 'unavailable' });
    expect(logs.join('\n')).not.toContain('wrong-secret');
  });

  it('a bucket that does not exist → unavailable, though S3 answers 404', async () => {
    const result = await readWith(env(), `${BUCKET}-missing`);

    expect(result).toEqual({ status: 'unavailable' });
    expect(logs).toEqual(['storage.error driver=s3 op=read code=NoSuchBucket']);
  });

  it('nothing listening at the endpoint → unavailable, quickly (no hang)', async () => {
    const startedAt = Date.now();

    const result = await readWith(env({ S3_ENDPOINT: 'http://127.0.0.1:1' }));

    expect(result).toEqual({ status: 'unavailable' });
    // Two attempts, each refused at once; far below any request timeout a client would notice.
    expect(Date.now() - startedAt).toBeLessThan(5000);
  });
});
