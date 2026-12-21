import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import { Logger } from '@nestjs/common';

import type { StorageAdapter } from './storage.adapter';

/** What a contract run needs from a driver's test setup. */
export interface StorageContractSubject {
  adapter: StorageAdapter;
  /** Stores an object under `key` WITHOUT the adapter (it has no write yet: profile editing adds one). */
  put(key: string, bytes: Buffer): Promise<void>;
  /** Called after each case: remove what `put` created. */
  cleanup?(): Promise<void>;
}

const collect = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

/**
 * The `StorageAdapter` contract, written once and run against EVERY driver (viewing plan Step 10:
 * "the same adapter tests against MinIO"): the local one in its unit spec, the S3 one against a real
 * S3-compatible store in test/storage-s3.e2e-spec.ts. If a driver passes this, the photo endpoint
 * behaves the same on top of it, which is the whole point of the boundary.
 *
 * Only behaviour every driver can promise is here. Driver specifics (ENOTDIR, permissions, SDK error
 * names) stay in each driver's own spec.
 *
 * A plain .ts file, not a .spec.ts: it defines tests but only runs when a spec calls it.
 */
export function describeStorageAdapterContract(
  driver: string,
  setup: () => Promise<StorageContractSubject>,
): void {
  describe(`StorageAdapter contract: ${driver}`, () => {
    let subject: StorageContractSubject;
    let logs: string[];
    // Unique per case, so cases never see each other's objects (the S3 bucket is shared by the run).
    let prefix: string;
    const BYTES = Buffer.from('RIFF\x0c\x00\x00\x00WEBPVP8 ');

    beforeEach(async () => {
      subject = await setup();
      prefix = `contract/${randomUUID()}`;
      logs = [];
      for (const level of ['log', 'warn', 'error'] as const) {
        jest
          .spyOn(Logger.prototype, level)
          .mockImplementation((m: string) => void logs.push(m));
      }
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      await subject.cleanup?.();
    });

    describe('read', () => {
      it('an existing object → found: the exact bytes, and their size', async () => {
        const key = `${prefix}/photo.webp`;
        await subject.put(key, BYTES);

        const result = await subject.adapter.read(key);

        expect(result.status).toBe('found');
        if (result.status !== 'found') return;
        expect(result.size).toBe(BYTES.length);
        expect((await collect(result.stream)).equals(BYTES)).toBe(true);
        expect(logs).toEqual([]);
      });

      it('no object under the key → not_found, nothing logged (an expected outcome)', async () => {
        await expect(
          subject.adapter.read(`${prefix}/missing.webp`),
        ).resolves.toEqual({ status: 'not_found' });
        expect(logs).toEqual([]);
      });

      it('a "folder" (a prefix of an existing key) is not an object → not_found', async () => {
        await subject.put(`${prefix}/photo.webp`, BYTES);

        await expect(subject.adapter.read(prefix)).resolves.toEqual({
          status: 'not_found',
        });
      });

      it.each(['', '/etc/passwd', 'users/../photo.webp', '..', 'a\\b.webp'])(
        'a malformed key %p → not_found, and the key is not logged',
        async (key) => {
          await expect(subject.adapter.read(key)).resolves.toEqual({
            status: 'not_found',
          });
          expect(logs).toEqual([
            expect.stringMatching(/^storage\.invalid_key driver=\S+ op=read$/),
          ]);
        },
      );

      it('a ".." segment never reaches an object, even one that its normalized form would name', async () => {
        await subject.put(`${prefix}/photo.webp`, BYTES);

        await expect(
          subject.adapter.read(`${prefix}/x/../photo.webp`),
        ).resolves.toEqual({ status: 'not_found' });
      });
    });

    describe('delete', () => {
      it('an existing object → deleted, and a later read → not_found', async () => {
        const key = `${prefix}/photo.webp`;
        await subject.put(key, BYTES);

        await expect(subject.adapter.delete(key)).resolves.toEqual({
          status: 'deleted',
        });
        await expect(subject.adapter.read(key)).resolves.toEqual({
          status: 'not_found',
        });
      });

      it('a missing object → deleted or not_found, never unavailable (a cleanup retry is safe)', async () => {
        // local: not_found (unlink knows). S3: deleted (DeleteObject is idempotent, 204 either way).
        const result = await subject.adapter.delete(`${prefix}/missing.webp`);

        expect(['deleted', 'not_found']).toContain(result.status);
      });

      it('a malformed key → not_found, nothing is deleted', async () => {
        const key = `${prefix}/photo.webp`;
        await subject.put(key, BYTES);

        await expect(
          subject.adapter.delete(`${prefix}/x/../photo.webp`),
        ).resolves.toEqual({ status: 'not_found' });
        const after = await subject.adapter.read(key);
        expect(after.status).toBe('found');
        // An unread stream holds a file handle (local) or a socket (S3) until it is destroyed.
        if (after.status === 'found') after.stream.destroy();
      });
    });
  });
}
