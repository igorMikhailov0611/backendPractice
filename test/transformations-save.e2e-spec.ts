import { randomUUID } from 'node:crypto';
import { readdir, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { StorageAdapter } from '@/core/storage/storage.adapter';
import { TransformationRecorder } from '@/modules/transformations/history/transformation-recorder';
import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';
import {
  ROW_GRACE_MS,
  SavedResultUploader,
} from '@/modules/transformations/saving/saved-result.uploader';
import { pngOf } from '@/modules/users/photo/photo-fixtures';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

const TEMP_DIR = process.env.TRANSFORM_TEMP_DIR!;
const KEPT = join(TEMP_DIR, 'kept');

/** `save=true` and the background upload, with real files and real Postgres (plan D3). */
describe('saving a result (e2e, step D3)', () => {
  jest.setTimeout(30_000);

  let app: NestFastifyApplication;
  let db: DataSource;
  let storage: StorageAdapter;
  let token: string;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
    storage = app.get(StorageAdapter);
  });
  afterAll(async () => {
    await app.close();
    await rm(TEMP_DIR, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await resetDatabase(app);
    await rm(KEPT, { recursive: true, force: true });
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    });
    const payload = {
      email: `save-${randomUUID()}@example.com`,
      password: 'correct horse 42',
    };
    const post = (url: string) => app.inject({ method: 'POST', url, payload });
    const { id } = (await post('/auth/register')).json<{ id: string }>();
    token = (await post('/auth/login')).cookies.find(
      ({ name }) => name === 'access_token',
    )!.value;
    await seedRbac(app, id);
    await app.get(TransformationPermissionSeeder).run();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    // Whatever happened, no request folder is left; only `kept` may exist.
    expect((await readdir(TEMP_DIR)).filter((n) => n !== 'kept')).toEqual([]);
  });

  const send = async (
    url: string,
    file: Blob,
    name: string,
    fields: Record<string, string>,
  ) => {
    const form = new FormData();
    form.append('file', file, name);
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    const body = new Response(form);
    return app.inject({
      method: 'POST',
      url,
      cookies: { access_token: token },
      payload: Buffer.from(await body.arrayBuffer()),
      headers: { 'content-type': body.headers.get('content-type')! },
    });
  };
  const convert = (save?: string, csv = 'a,b\n1,2\n') =>
    send('/api/convert', new Blob([csv], { type: 'text/csv' }), 'x.csv', {
      targetFormat: 'json',
      ...(save && { save }),
    });

  const tick = () => app.get(SavedResultUploader).tick();
  const row = async () => {
    const rows = await db.query<
      { status: string; storage_key: string; storage_status: string }[]
    >('SELECT status, storage_key, storage_status FROM transformations');
    expect(rows).toHaveLength(1);
    return rows[0];
  };
  const kept = () => readdir(KEPT).catch(() => [] as string[]);
  const stored = async (key: string) => {
    const found = await storage.read(key);
    return found.status === 'found' ? buffer(found.stream) : null;
  };
  const storageDown = () =>
    jest.spyOn(storage, 'write').mockResolvedValue({ status: 'unavailable' });
  /** As if the conversion had finished that long ago. */
  const age = (interval: string) =>
    db.query(
      `UPDATE transformations SET created_at = created_at - $1::interval,
         completed_at = completed_at - $1::interval`,
      [interval],
    );

  it('the response does not wait: first pending, then stored, byte for byte', async () => {
    const res = await convert('true');

    expect(res.statusCode).toBe(200);
    const { storage_key: key, storage_status } = await row();
    expect(storage_status).toBe('pending');
    expect(key).toMatch(/^transformations\/[0-9a-f]{64}\.json$/);
    expect(await stored(key)).toBeNull();

    expect(await tick()).toMatchObject({ stored: 1 });

    expect((await row()).storage_status).toBe('stored');
    expect(await stored(key)).toEqual(res.rawPayload);
    expect(await kept()).toEqual([]);
    expect(await tick()).toMatchObject({ stored: 0, retry: 0 });
  });

  it('the history shows the status, never the key', async () => {
    await convert('true');

    const res = await app.inject({
      method: 'GET',
      url: '/api/transformations/history',
      cookies: { access_token: token },
    });

    expect(res.json()).toMatchObject({ items: [{ storageStatus: 'pending' }] });
    expect(res.body).not.toContain((await row()).storage_key.slice(-20));
  });

  it('an image is stored with its own content type', async () => {
    const write = jest.spyOn(storage, 'write');
    const png = new Blob([new Uint8Array(await pngOf(8, 8))], {
      type: 'image/png',
    });
    const res = await send('/api/images/convert', png, 'x.png', {
      targetFormat: 'jpeg',
      save: 'true',
    });
    await tick();

    expect(write).toHaveBeenCalledWith(
      expect.stringMatching(/\.jpeg$/),
      res.rawPayload,
      'image/jpeg',
    );
  });

  it.each([undefined, 'false'])('save=%s → nothing is kept', async (save) => {
    expect((await convert(save)).statusCode).toBe(200);

    expect(await row()).toMatchObject({
      storage_key: null,
      storage_status: null,
    });
    expect(await kept()).toEqual([]);
  });

  it('a failed conversion saves nothing', async () => {
    expect((await convert('true', 'a,b\n1\n')).statusCode).toBe(400);

    expect(await row()).toMatchObject({
      status: 'error',
      storage_status: null,
    });
    expect(await kept()).toEqual([]);
  });

  it('the history write fails → 503, and the copy is removed', async () => {
    jest
      .spyOn(app.get(TransformationRecorder), 'record')
      .mockRejectedValue(new Error('connection lost'));

    expect((await convert('true')).statusCode).toBe(503);
    expect(await kept()).toEqual([]);
  });

  describe('storage is down', () => {
    it('the client still gets the file; the upload is retried until it works', async () => {
      const down = storageDown();
      expect((await convert('true')).statusCode).toBe(200);

      expect(await tick()).toMatchObject({ retry: 1, stored: 0 });
      expect((await row()).storage_status).toBe('pending');
      expect(await kept()).toHaveLength(1);

      down.mockRestore();
      expect(await tick()).toMatchObject({ stored: 1 });
      expect((await row()).storage_status).toBe('stored');
    });

    it('for over 24 hours → failed; the conversion is still a success', async () => {
      storageDown();
      await convert('true');
      await age('23 hours');
      expect(await tick()).toMatchObject({ failed: 0, retry: 1 });

      await age('2 hours');
      expect(await tick()).toMatchObject({ failed: 1, retry: 0 });

      expect(await row()).toMatchObject({
        status: 'success',
        storage_status: 'failed',
      });
      expect(await kept()).toEqual([]);
    });
  });

  it('the local copy is lost → failed after 24 hours, not pending for ever', async () => {
    await convert('true');
    await rm(KEPT, { recursive: true });
    expect(await tick()).toMatchObject({ failed: 0 });

    await age('25 hours');
    await tick();

    expect((await row()).storage_status).toBe('failed');
  });

  describe('a crash', () => {
    it('after the upload, before the row is updated: the next pass finishes', async () => {
      const res = await convert('true');
      const { storage_key: key } = await row();
      await storage.write(key, res.rawPayload, 'application/json');

      expect(await tick()).toMatchObject({ stored: 1 });
      expect((await row()).storage_status).toBe('stored');
    });

    it('after the row is updated: only the local copy is removed', async () => {
      const res = await convert('true');
      const { storage_key: key } = await row();
      await storage.write(key, res.rawPayload, 'application/json');
      await db.query(`UPDATE transformations SET storage_status = 'stored'`);

      expect(await tick()).toMatchObject({ stored: 0, discarded: 1 });
      expect(await kept()).toEqual([]);
      expect(await stored(key)).toEqual(res.rawPayload);
    });
  });

  describe('the account is deleted', () => {
    it('during the upload: the new object does not survive', async () => {
      await convert('true');
      const { storage_key: key } = await row();
      const write = storage.write.bind(storage) as StorageAdapter['write'];
      jest.spyOn(storage, 'write').mockImplementation(async (...args) => {
        await db.query('DELETE FROM transformations'); // the eraser, which found no object yet
        return write(...args);
      });

      expect(await tick()).toMatchObject({ discarded: 1, stored: 0 });

      expect(await stored(key)).toBeNull();
      expect(await kept()).toEqual([]);
    });

    it('before the upload: the copy goes after a grace period, or a retry if storage is down', async () => {
      await convert('true');
      await db.query('DELETE FROM transformations');
      expect(await tick()).toMatchObject({ waiting: 1 });

      const [name] = await kept();
      const old = new Date(Date.now() - ROW_GRACE_MS - 1000);
      await utimes(join(KEPT, name), old, old);
      const down = jest
        .spyOn(storage, 'delete')
        .mockResolvedValue({ status: 'unavailable' });
      expect(await tick()).toMatchObject({ retry: 1 });
      expect(await kept()).toEqual([name]);

      down.mockRestore();
      expect(await tick()).toMatchObject({ discarded: 1 });
      expect(await kept()).toEqual([]);
    });
  });
});
