import { Readable } from 'node:stream';

import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  NoSuchBucket,
  NoSuchKey,
  type S3Client,
} from '@aws-sdk/client-s3';
import { Logger } from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';

import { createS3Client, S3StorageAdapter } from './s3-storage.adapter';

const BUCKET = 'secret-bucket';
const KEY = 'users/u1/secret-key.webp';

/** An SDK-shaped service error: what `client.send` rejects with for an S3 error response. */
const s3Error = (name: string, httpStatusCode: number) =>
  Object.assign(new Error(`The ${name} for ${KEY} in ${BUCKET}`), {
    name,
    $metadata: { httpStatusCode },
  });

/**
 * Unit tests with a mocked client: the SDK's own behaviour (signing, retries, HTTP) is not ours to
 * test. The same adapter runs against a real S3-compatible store in test/storage-s3.e2e-spec.ts.
 */
describe('S3StorageAdapter', () => {
  let adapter: S3StorageAdapter;
  let logs: string[];
  const send = jest.fn<Promise<unknown>, [unknown]>();

  beforeEach(() => {
    jest.restoreAllMocks();
    send.mockReset();
    logs = [];
    adapter = new S3StorageAdapter({ send } as unknown as S3Client, BUCKET);
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((m: string) => void logs.push(m));
    }
  });

  /** Nothing that identifies the object or the store may reach the log. */
  const expectNoSecretsLogged = () => {
    const all = logs.join('\n');
    expect(all).not.toContain('secret-key');
    expect(all).not.toContain(BUCKET);
    expect(all).not.toContain('The '); // the error message
  };

  describe('read', () => {
    it('found → the body stream and ContentLength, from GetObject on the bucket + key', async () => {
      const body = Readable.from([Buffer.from('RIFF')]);
      send.mockResolvedValue({ Body: body, ContentLength: 4 });

      const result = await adapter.read(KEY);

      expect(result).toEqual({ status: 'found', stream: body, size: 4 });
      const command = send.mock.calls[0][0] as GetObjectCommand;
      expect(command).toBeInstanceOf(GetObjectCommand);
      expect(command.input).toEqual({ Bucket: BUCKET, Key: KEY });
      expect(logs).toEqual([]);
    });

    it('a response we cannot stream (no length) → unavailable, and the body is released', async () => {
      const body = Readable.from([Buffer.from('RIFF')]);
      send.mockResolvedValue({ Body: body, ContentLength: undefined });

      await expect(adapter.read(KEY)).resolves.toEqual({
        status: 'unavailable',
      });
      expect(body.destroyed).toBe(true);
      expect(logs).toEqual([
        'storage.error driver=s3 op=read code=bad_response',
      ]);
    });

    it.each(['', '/abs.webp', 'users/../x.webp', 'a\\b', 'a\0b'])(
      'malformed key %p → not_found WITHOUT a request',
      async (key) => {
        await expect(adapter.read(key)).resolves.toEqual({
          status: 'not_found',
        });
        expect(send).not.toHaveBeenCalled();
        expect(logs).toEqual(['storage.invalid_key driver=s3 op=read']);
      },
    );
  });

  describe('delete', () => {
    it('→ deleted, via DeleteObject (S3 answers 204 for a missing key too)', async () => {
      send.mockResolvedValue({});

      await expect(adapter.delete(KEY)).resolves.toEqual({
        status: 'deleted',
      });
      const command = send.mock.calls[0][0] as DeleteObjectCommand;
      expect(command).toBeInstanceOf(DeleteObjectCommand);
      expect(command.input).toEqual({ Bucket: BUCKET, Key: KEY });
    });

    it('malformed key → not_found WITHOUT a request', async () => {
      await expect(adapter.delete('../x')).resolves.toEqual({
        status: 'not_found',
      });
      expect(send).not.toHaveBeenCalled();
    });
  });

  /**
   * The error mapping (`failure`). The point: only "this KEY has no object" is not_found. Everything
   * that says "the storage or its configuration is broken" is unavailable and logged, even when it
   * also comes with a 404, because it would otherwise raise the wrong alarm (photo_inconsistent).
   */
  describe('error mapping', () => {
    it('NoSuchKey → not_found, nothing logged (an expected outcome)', async () => {
      send.mockRejectedValue(
        new NoSuchKey({ message: 'gone', $metadata: { httpStatusCode: 404 } }),
      );

      await expect(adapter.read(KEY)).resolves.toEqual({
        status: 'not_found',
      });
      expect(logs).toEqual([]);
    });

    it('NoSuchBucket → unavailable: a 404, but a misconfiguration, not a missing photo', async () => {
      send.mockRejectedValue(
        new NoSuchBucket({
          message: `no ${BUCKET}`,
          $metadata: { httpStatusCode: 404 },
        }),
      );

      await expect(adapter.read(KEY)).resolves.toEqual({
        status: 'unavailable',
      });
      expect(logs).toEqual([
        'storage.error driver=s3 op=read code=NoSuchBucket',
      ]);
      expectNoSecretsLogged();
    });

    it.each([
      ['SignatureDoesNotMatch', 403],
      ['AccessDenied', 403],
      ['InternalError', 500],
      ['SlowDown', 503],
    ])('%s (%i) → unavailable, logged by name', async (name, status) => {
      send.mockRejectedValue(s3Error(name, status));

      await expect(adapter.read(KEY)).resolves.toEqual({
        status: 'unavailable',
      });
      expect(logs).toEqual([`storage.error driver=s3 op=read code=${name}`]);
      expectNoSecretsLogged();
    });

    it('the store is down (no HTTP response at all) → unavailable', async () => {
      send.mockRejectedValue(
        Object.assign(new AggregateError([], `connect ${BUCKET}`), {
          code: 'ECONNREFUSED',
        }),
      );

      await expect(adapter.read(KEY)).resolves.toEqual({
        status: 'unavailable',
      });
      expect(logs).toEqual([
        expect.stringMatching(/^storage\.error driver=s3 op=read code=\S+$/),
      ]);
      expectNoSecretsLogged();
    });

    it('something that is not even an Error → unavailable, code=unknown', async () => {
      send.mockRejectedValue(`raw ${KEY}`);

      await expect(adapter.read(KEY)).resolves.toEqual({
        status: 'unavailable',
      });
      expect(logs).toEqual(['storage.error driver=s3 op=read code=unknown']);
      expectNoSecretsLogged();
    });

    it('delete uses the same mapping (op=delete in the line)', async () => {
      send.mockRejectedValue(s3Error('AccessDenied', 403));

      await expect(adapter.delete(KEY)).resolves.toEqual({
        status: 'unavailable',
      });
      expect(logs).toEqual([
        'storage.error driver=s3 op=delete code=AccessDenied',
      ]);
    });
  });
  describe('write', () => {
    it('PutObject with the bucket, key, bytes, content type and length → written', async () => {
      send.mockResolvedValue({});
      const bytes = Buffer.from('webp-bytes');

      await expect(adapter.write(KEY, bytes, 'image/webp')).resolves.toEqual({
        status: 'written',
      });

      const command = send.mock.calls[0][0] as PutObjectCommand;
      expect(command).toBeInstanceOf(PutObjectCommand);
      expect(command.input).toEqual({
        Bucket: BUCKET,
        Key: KEY,
        Body: bytes,
        ContentType: 'image/webp',
        ContentLength: bytes.length,
      });
    });

    it('an SDK error → unavailable, the error NAME logged, nothing that names the object', async () => {
      send.mockRejectedValue(s3Error('AccessDenied', 403));

      await expect(
        adapter.write(KEY, Buffer.from('x'), 'image/webp'),
      ).resolves.toEqual({
        status: 'unavailable',
      });
      expect(logs).toEqual([
        'storage.error driver=s3 op=write code=AccessDenied',
      ]);
      expectNoSecretsLogged();
    });
  });

  describe('listOlderThan', () => {
    const OLD = new Date('2026-01-01T00:00:00Z');
    const NEW = new Date('2026-06-01T00:00:00Z');
    const CUTOFF = new Date('2026-03-01T00:00:00Z');

    it('pages through ListObjectsV2 and keeps only keys modified before the cutoff', async () => {
      send
        .mockResolvedValueOnce({
          Contents: [
            { Key: 'photos/a.webp', LastModified: OLD },
            { Key: 'photos/b.webp', LastModified: NEW },
          ],
          IsTruncated: true,
          NextContinuationToken: 'page-2',
        })
        .mockResolvedValueOnce({
          Contents: [{ Key: 'photos/c.webp', LastModified: OLD }],
          IsTruncated: false,
        });

      await expect(adapter.listOlderThan('photos/', CUTOFF)).resolves.toEqual({
        status: 'listed',
        keys: ['photos/a.webp', 'photos/c.webp'],
      });
      const [first, second] = send.mock.calls.map(
        (c) => c[0] as ListObjectsV2Command,
      );
      expect(first.input).toEqual({
        Bucket: BUCKET,
        Prefix: 'photos/',
        ContinuationToken: undefined,
      });
      expect(second.input.ContinuationToken).toBe('page-2');
    });

    it('an empty bucket → listed, no keys', async () => {
      send.mockResolvedValue({ IsTruncated: false });

      await expect(adapter.listOlderThan('photos/', CUTOFF)).resolves.toEqual({
        status: 'listed',
        keys: [],
      });
    });

    it('an SDK error → unavailable', async () => {
      send.mockRejectedValue(s3Error('NoSuchBucket', 404));

      await expect(adapter.listOlderThan('photos/', CUTOFF)).resolves.toEqual({
        status: 'unavailable',
      });
      expectNoSecretsLogged();
    });

    it('a prefix that is not a folder → unavailable without a call', async () => {
      await expect(adapter.listOlderThan('photos', CUTOFF)).resolves.toEqual({
        status: 'unavailable',
      });
      expect(send).not.toHaveBeenCalled();
    });
  });
});

describe('createS3Client', () => {
  const config = (env: Record<string, string | boolean>) =>
    ({ get: (key: string) => env[key] }) as unknown as ConfigService;

  it('self-hosted store: endpoint, path-style addressing, static keys', async () => {
    const client = createS3Client(
      config({
        S3_REGION: 'us-east-1',
        S3_ENDPOINT: 'http://localhost:8333',
        S3_FORCE_PATH_STYLE: true,
        S3_ACCESS_KEY_ID: 'id',
        S3_SECRET_ACCESS_KEY: 'secret',
      }),
    );

    expect(client.config.forcePathStyle).toBe(true);
    await expect(client.config.region()).resolves.toBe('us-east-1');
    await expect(client.config.credentials()).resolves.toMatchObject({
      accessKeyId: 'id',
      secretAccessKey: 'secret',
    });
  });

  it('AWS itself: no endpoint override, virtual-hosted addressing', () => {
    const client = createS3Client(
      config({ S3_REGION: 'eu-central-1', S3_FORCE_PATH_STYLE: false }),
    );

    expect(client.config.forcePathStyle).toBe(false);
    expect(client.config.endpoint).toBeUndefined();
  });
});
