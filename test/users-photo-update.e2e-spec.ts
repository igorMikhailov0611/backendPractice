import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import sharp from 'sharp';
import { DataSource } from 'typeorm';

import { StorageAdapter } from '@/core/storage/storage.adapter';
import {
  animatedWebp,
  gifOf,
  jpegWithGps,
  pngBomb,
  pngOf,
  SVG,
} from '@/modules/users/photo/photo-fixtures';
import { UserPhotoService } from '@/modules/users/user-photo.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

const STORAGE_ROOT = process.env.STORAGE_LOCAL_ROOT!;
const KEY_SHAPE = /^photos\/[0-9a-f]{64}\.webp$/;

interface Part {
  name: string;
  data: Buffer | string;
  /** Set → a file part with this Content-Type; unset → a plain text field. */
  type?: string;
  filename?: string;
}

/** A `multipart/form-data` body, built by hand so tests can also send malformed ones. */
function multipart(parts: Part[]) {
  const boundary = `----e2e${randomUUID()}`;
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const disposition =
      part.type === undefined
        ? `form-data; name="${part.name}"`
        : `form-data; name="${part.name}"; filename="${part.filename ?? 'photo.bin'}"`;
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: ${disposition}\r\n` +
          (part.type ? `Content-Type: ${part.type}\r\n` : '') +
          '\r\n',
      ),
      Buffer.isBuffer(part.data) ? part.data : Buffer.from(part.data),
      Buffer.from('\r\n'),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

/** `PUT /users/{id}/photo` + `DELETE /users/{id}/photo` (update doc 1.3.4–1.3.5, plan Step A9). */
describe('PUT / DELETE /users/{userId}/photo (e2e, update Step A9)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let admin: { id: string; token: string };
  let plain: { id: string; token: string };

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
  });
  afterAll(async () => {
    await app.close();
    await rm(STORAGE_ROOT, { recursive: true, force: true });
  });

  const PASSWORD = 'correct horse 42';

  async function registerAndLogin() {
    const email = `photo-up-${randomUUID()}@example.com`;
    const reg = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email, password: PASSWORD },
    });
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: PASSWORD },
    });
    return {
      id: reg.json<{ id: string }>().id,
      token: login.cookies.find((c) => c.name === 'access_token')!.value,
    };
  }

  beforeEach(async () => {
    await rm(STORAGE_ROOT, { recursive: true, force: true });
    await resetDatabase(app);
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    });
    admin = await registerAndLogin();
    plain = await registerAndLogin();
    await seedRbac(app, admin.id);
  });
  afterEach(() => jest.restoreAllMocks());

  const put = (
    who: { token: string } | null,
    userId: string,
    body: {
      payload: Buffer | string | object;
      headers?: Record<string, string>;
    },
  ) =>
    app.inject({
      method: 'PUT',
      url: `/users/${userId}/photo`,
      cookies: who ? { access_token: who.token } : {},
      ...body,
    });

  const upload = async (
    who: { token: string },
    userId: string,
    data: Buffer,
    type = 'image/png',
  ) => put(who, userId, multipart([{ name: 'file', data, type }]));

  const remove = (who: { token: string }, userId: string) =>
    app.inject({
      method: 'DELETE',
      url: `/users/${userId}/photo`,
      cookies: { access_token: who.token },
    });

  const row = async (id: string) =>
    (
      await db.query<{ photo_key: string | null; updated_at: Date }[]>(
        'SELECT photo_key, updated_at FROM users WHERE id = $1',
        [id],
      )
    )[0];

  const jobs = () =>
    db.query<{ object_key: string; reason: string; status: string }[]>(
      'SELECT object_key, reason, status FROM storage_cleanup_jobs ORDER BY created_at',
    );

  /** Every stored object, as keys. Empty if nothing was ever written. */
  const storedKeys = async (): Promise<string[]> => {
    try {
      const entries = await readdir(STORAGE_ROOT, {
        recursive: true,
        withFileTypes: true,
      });
      return entries
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name).slice(STORAGE_ROOT.length + 1));
    } catch {
      return [];
    }
  };

  describe('PUT: success', () => {
    it('Self uploads a PNG → 200 safe profile with photoUrl; a WebP under a random key; GET serves it', async () => {
      const res = await upload(plain, plain.id, await pngOf(2000, 1000));

      expect(res.statusCode).toBe(200);
      expect(res.json<{ photoUrl: string }>().photoUrl).toBe(
        `https://api.e2e.test/users/${plain.id}/photo`,
      );
      expect(res.body).not.toContain('photos/');
      const { photo_key } = await row(plain.id);
      expect(photo_key).toMatch(KEY_SHAPE);
      expect(photo_key).not.toContain(plain.id);

      const stored = await readFile(join(STORAGE_ROOT, photo_key!));
      const meta = await sharp(stored).metadata();
      expect(meta).toMatchObject({ format: 'webp', width: 1024, height: 512 });

      const get = await app.inject({
        method: 'GET',
        url: `/users/${plain.id}/photo`,
        cookies: { access_token: plain.token },
      });
      expect(get.statusCode).toBe(200);
      expect(get.rawPayload.equals(stored)).toBe(true);
      expect(await jobs()).toEqual([]);
    });

    it('EXIF with GPS coordinates is gone from the stored object', async () => {
      await upload(plain, plain.id, await jpegWithGps(), 'image/jpeg');

      const stored = await readFile(
        join(STORAGE_ROOT, (await row(plain.id)).photo_key!),
      );
      expect((await sharp(stored).metadata()).exif).toBeUndefined();
      expect(stored.includes('fixture-owner')).toBe(false);
    });

    it('replacing: a new key; the old key is queued as photo_replaced in the same transaction', async () => {
      await upload(plain, plain.id, await pngOf(100, 100));
      const oldKey = (await row(plain.id)).photo_key!;

      const res = await upload(plain, plain.id, await pngOf(200, 200));

      expect(res.statusCode).toBe(200);
      const newKey = (await row(plain.id)).photo_key!;
      expect(newKey).not.toBe(oldKey);
      expect(await jobs()).toEqual([
        { object_key: oldKey, reason: 'photo_replaced', status: 'queued' },
      ]);
    });

    it("an admin (update_any) uploads someone else's photo → 200", async () => {
      expect(
        (await upload(admin, plain.id, await pngOf(64, 64))).statusCode,
      ).toBe(200);
      expect((await row(plain.id)).photo_key).toMatch(KEY_SHAPE);
    });

    it('a blocked target is still editable', async () => {
      await db.query(`UPDATE users SET status = 'blocked' WHERE id = $1`, [
        plain.id,
      ]);

      expect(
        (await upload(admin, plain.id, await pngOf(64, 64))).statusCode,
      ).toBe(200);
    });
  });

  describe('PUT: access and target', () => {
    it('no cookie → 401', async () => {
      expect((await put(null, plain.id, multipart([]))).statusCode).toBe(401);
    });

    it("someone else's id without update_any → 403, nothing stored", async () => {
      const res = await upload(plain, admin.id, await pngOf(64, 64));

      expect(res.statusCode).toBe(403);
      expect(await storedKeys()).toEqual([]);
    });

    it('admin, unknown UUID → 404, and no object is written (the pre-check runs before storage)', async () => {
      const res = await upload(admin, randomUUID(), await pngOf(64, 64));

      expect(res.statusCode).toBe(404);
      expect(await storedKeys()).toEqual([]);
    });

    it.each(['pending', 'deleting', 'deleted'])(
      'a %s target → 409, nothing stored',
      async (status) => {
        await db.query('UPDATE users SET status = $2 WHERE id = $1', [
          plain.id,
          status,
        ]);

        const res = await upload(admin, plain.id, await pngOf(64, 64));

        expect(res.statusCode).toBe(409);
        expect(await storedKeys()).toEqual([]);
      },
    );
  });

  describe('PUT: the file', () => {
    it.each([
      ['an SVG', () => Promise.resolve(SVG), 'image/svg+xml'],
      ['an SVG declared as PNG', () => Promise.resolve(SVG), 'image/png'],
      ['a GIF', () => gifOf(64, 64), 'image/gif'],
      ['PNG bytes declared as JPEG', () => pngOf(64, 64), 'image/jpeg'],
    ])('%s → 415 unsupported_media_type', async (_, make, type) => {
      const res = await upload(plain, plain.id, await make(), type);

      expect(res.statusCode).toBe(415);
      expect(res.json<{ code: string }>().code).toBe('unsupported_media_type');
      expect((await row(plain.id)).photo_key).toBeNull();
    });

    it('a JSON body instead of multipart → 415', async () => {
      const res = await put(plain, plain.id, { payload: { file: 'x' } });

      expect(res.statusCode).toBe(415);
    });

    it('over 5 MiB → 413 payload_too_large', async () => {
      const big = Buffer.concat([
        await pngOf(64, 64),
        randomBytes(5 * 1024 * 1024),
      ]);

      const res = await upload(plain, plain.id, big);

      expect(res.statusCode).toBe(413);
      expect(res.json<{ code: string }>().code).toBe('payload_too_large');
    });

    it.each([
      ['a decompression bomb', () => Promise.resolve(pngBomb()), 'image/png'],
      ['an animated WebP', () => animatedWebp(), 'image/webp'],
      ['63×63 pixels', () => pngOf(63, 63), 'image/png'],
      [
        'a truncated PNG',
        async () => (await pngOf(300, 300)).subarray(0, 200),
        'image/png',
      ],
    ])('%s → 400', async (_, make, type) => {
      const res = await upload(plain, plain.id, await make(), type);

      expect(res.statusCode).toBe(400);
      expect(await storedKeys()).toEqual([]);
    });

    it.each([
      [
        'two files',
        async () => [
          { name: 'file', data: await pngOf(64, 64), type: 'image/png' },
          { name: 'file', data: await pngOf(64, 64), type: 'image/png' },
        ],
      ],
      [
        'a file and a text field',
        async () => [
          { name: 'file', data: await pngOf(64, 64), type: 'image/png' },
          { name: 'note', data: 'hello' },
        ],
      ],
      [
        'a text field first',
        async () => [
          { name: 'note', data: 'hello' },
          { name: 'file', data: await pngOf(64, 64), type: 'image/png' },
        ],
      ],
      [
        'another field name',
        async () => [
          { name: 'photo', data: await pngOf(64, 64), type: 'image/png' },
        ],
      ],
      ['no parts at all', () => Promise.resolve([])],
    ])('%s → 400, nothing stored', async (_, make) => {
      const res = await put(plain, plain.id, multipart(await make()));

      expect(res.statusCode).toBe(400);
      expect((await row(plain.id)).photo_key).toBeNull();
      expect(await storedKeys()).toEqual([]);
    });
  });

  describe('PUT: partial failures', () => {
    it('storage write fails → 503, the profile keeps its old photo, no job', async () => {
      await upload(plain, plain.id, await pngOf(64, 64));
      const before = await row(plain.id);
      jest
        .spyOn(app.get(StorageAdapter), 'write')
        .mockResolvedValue({ status: 'unavailable' });

      const res = await upload(plain, plain.id, await pngOf(100, 100));

      expect(res.statusCode).toBe(503);
      expect(res.json<{ code: string }>().code).toBe('service_unavailable');
      expect(await row(plain.id)).toEqual(before);
      expect(await jobs()).toEqual([]);
    });

    it('the transaction fails after the write → the new object is deleted again', async () => {
      jest
        .spyOn(
          UserPhotoService.prototype as unknown as {
            swapLocked: () => Promise<never>;
          },
          'swapLocked',
        )
        .mockRejectedValue(new Error('simulated commit failure'));

      const res = await upload(plain, plain.id, await pngOf(64, 64));

      expect(res.statusCode).toBe(500);
      expect((await row(plain.id)).photo_key).toBeNull();
      expect(await storedKeys()).toEqual([]);
    });
  });

  describe('DELETE', () => {
    it('with a photo → 204, photo_key null, the key queued as photo_cleared, the object left to the worker', async () => {
      await upload(plain, plain.id, await pngOf(64, 64));
      const key = (await row(plain.id)).photo_key!;

      const res = await remove(plain, plain.id);

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
      expect((await row(plain.id)).photo_key).toBeNull();
      expect(await jobs()).toEqual([
        { object_key: key, reason: 'photo_cleared', status: 'queued' },
      ]);
      expect(await storedKeys()).toEqual([key]);
    });

    it('without a photo → 204, updatedAt unchanged, no job', async () => {
      const before = await row(plain.id);

      expect((await remove(plain, plain.id)).statusCode).toBe(204);
      expect(await row(plain.id)).toEqual(before);
      expect(await jobs()).toEqual([]);
    });

    it('storage being down does not matter: DELETE never calls it', async () => {
      await upload(plain, plain.id, await pngOf(64, 64));
      const del = jest.spyOn(app.get(StorageAdapter), 'delete');

      expect((await remove(plain, plain.id)).statusCode).toBe(204);
      expect(del).not.toHaveBeenCalled();
    });

    it("someone else's id without update_any → 403; with it → 204", async () => {
      await upload(admin, admin.id, await pngOf(64, 64));

      expect((await remove(plain, admin.id)).statusCode).toBe(403);
      expect((await row(admin.id)).photo_key).not.toBeNull();
      await upload(admin, plain.id, await pngOf(64, 64));
      expect((await remove(admin, plain.id)).statusCode).toBe(204);
    });

    it('admin, unknown UUID → 404; a deleting target → 409', async () => {
      expect((await remove(admin, randomUUID())).statusCode).toBe(404);
      await db.query(`UPDATE users SET status = 'deleting' WHERE id = $1`, [
        plain.id,
      ]);
      expect((await remove(admin, plain.id)).statusCode).toBe(409);
    });
  });
});
