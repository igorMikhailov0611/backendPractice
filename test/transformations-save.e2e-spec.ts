import { randomUUID } from 'node:crypto';
import { readdir, rm, utimes, writeFile } from 'node:fs/promises';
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
  UPLOAD_BATCH_SIZE,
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
      {
        status: string;
        stored_file_key: string;
        storage_status: string;
        stored_file_until: Date | null;
        storage_error_code: string | null;
        created_at: Date;
      }[]
    >(
      `SELECT status, stored_file_key, storage_status, stored_file_until, storage_error_code, created_at
       FROM transformations`,
    );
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
  /** The sweep looks only at files past the grace period. */
  const makeOld = async () => {
    const [name] = await kept();
    const old = new Date(Date.now() - ROW_GRACE_MS - 1000);
    await utimes(join(KEPT, name), old, old);
  };
  /** As if the conversion had finished that long ago. */
  const age = (interval: string) =>
    db.query(
      `UPDATE transformations SET created_at = created_at - $1::interval,
         completed_at = completed_at - $1::interval`,
      [interval],
    );

  it('the response does not wait: first pending, then available, byte for byte', async () => {
    const res = await convert('true');

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-save-status']).toBe('pending');
    const { stored_file_key: key, storage_status } = await row();
    expect(storage_status).toBe('pending');
    expect(key).toMatch(/^transformations\/[0-9a-f]{64}\.json$/);
    expect(await stored(key)).toBeNull();

    expect(await tick()).toMatchObject({ available: 1 });

    const saved = await row();
    expect(saved.storage_status).toBe('available');
    // The upload was later than created_at, but the row, and the file with it, goes after 90 days.
    expect(saved.stored_file_until!.getTime()).toBe(
      saved.created_at.getTime() + 90 * 24 * 60 * 60 * 1000,
    );
    expect(await stored(key)).toEqual(res.rawPayload);
    expect(await kept()).toEqual([]);
    expect(await tick()).toMatchObject({ available: 0, retry: 0 });
  });

  it('the history shows the status, never the key', async () => {
    await convert('true');

    const res = await app.inject({
      method: 'GET',
      url: '/api/transformations/history',
      cookies: { access_token: token },
    });

    expect(res.json()).toMatchObject({ items: [{ storageStatus: 'pending' }] });
    expect(res.body).not.toContain((await row()).stored_file_key.slice(-20));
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
    const res = await convert(save);

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-save-status']).toBe('not_requested');

    expect(await row()).toMatchObject({
      stored_file_key: null,
      storage_status: 'not_requested',
    });
    expect(await kept()).toEqual([]);
  });

  it('a failed conversion saves nothing', async () => {
    const res = await convert('true', 'a,b\n1\n');

    expect(res.statusCode).toBe(400);
    expect(res.headers['x-save-status']).toBeUndefined();

    expect(await row()).toMatchObject({
      status: 'error',
      storage_status: 'not_requested',
    });
    expect(await kept()).toEqual([]);
  });

  it('X-Transformation-Id is the id in the history, for images too', async () => {
    const png = new Blob([new Uint8Array(await pngOf(8, 8))], {
      type: 'image/png',
    });
    const sent = [
      await convert(),
      await send('/api/images/convert', png, 'x.png', {
        targetFormat: 'jpeg',
        save: 'true',
      }),
    ];

    expect(sent.map((r) => r.headers['x-save-status'])).toEqual([
      'not_requested',
      'pending',
    ]);
    const rows = await db.query<{ id: string }[]>(
      'SELECT id FROM transformations ORDER BY created_at',
    );
    expect(sent.map((r) => r.headers['x-transformation-id'])).toEqual(
      rows.map(({ id }) => id),
    );
  });

  it('a frontend on a trusted origin may read these headers, the file name and Retry-After', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/convert/formats',
      headers: { origin: 'https://app.e2e.test' },
    });

    expect(res.headers).toMatchObject({
      'access-control-allow-origin': 'https://app.e2e.test',
      'access-control-expose-headers':
        'X-Transformation-Id, X-Save-Status, Content-Disposition, Retry-After',
    });
  });

  it('the copy cannot be kept → 200 with the whole file; the history says error', async () => {
    await convert(); // creates TRANSFORM_TEMP_DIR
    await db.query('DELETE FROM transformations');
    await writeFile(KEPT, 'a file where the folder should be');

    const res = await convert('true');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([{ a: '1', b: '2' }]);
    expect(res.headers['x-save-status']).toBe('error');
    expect(await row()).toMatchObject({
      status: 'success',
      storage_status: 'error',
      storage_error_code: 'copy_failed',
      stored_file_key: null,
      stored_file_until: null,
    });
    const history = await app.inject({
      method: 'GET',
      url: '/api/transformations/history',
      cookies: { access_token: token },
    });
    expect(history.json()).toMatchObject({
      items: [{ storageStatus: 'error', hasStoredFile: false }],
    });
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

      expect(await tick()).toMatchObject({ retry: 1, available: 0 });
      expect((await row()).storage_status).toBe('pending');
      expect(await kept()).toHaveLength(1);

      down.mockRestore();
      expect(await tick()).toMatchObject({ available: 1 });
      expect((await row()).storage_status).toBe('available');
    });

    it('for over 24 hours → error; the conversion is still a success', async () => {
      storageDown();
      await convert('true');
      await age('23 hours');
      expect(await tick()).toMatchObject({ failed: 0, retry: 1 });

      await age('2 hours');
      await makeOld();
      expect(await tick()).toMatchObject({ failed: 1, retry: 0 });

      expect(await row()).toMatchObject({
        status: 'success',
        storage_status: 'error',
        storage_error_code: 'storage_unavailable',
      });
      expect(await kept()).toEqual([]);
    });
  });

  it('the local copy is lost → error at the next pass; the conversion is still a success', async () => {
    await convert('true');
    await rm(KEPT, { recursive: true });

    expect(await tick()).toMatchObject({ failed: 1, retry: 0 });

    expect(await row()).toMatchObject({
      status: 'success',
      storage_status: 'error',
      storage_error_code: 'copy_lost',
    });
    expect(await tick()).toMatchObject({ failed: 0 });
  });

  it('one lost copy does not hold up the others', async () => {
    await convert('true');
    await rm(KEPT, { recursive: true });
    await convert('true');

    expect(await tick()).toMatchObject({ failed: 1, available: 1 });
  });

  it('works through more rows than one batch, once each', async () => {
    const total = UPLOAD_BATCH_SIZE + 3;
    await convert('true');
    const [name] = await kept();
    // Copies of the one real row, each with its own file.
    for (let i = 1; i < total; i++) {
      const file = `${i.toString(16).padStart(64, '0')}.json`;
      await writeFile(join(KEPT, file), '[]');
      await db.query(
        `INSERT INTO transformations (id, user_id, type, source_format, target_format, status,
           input_size, output_size, duration_ms, created_at, completed_at, stored_file_key, storage_status)
         SELECT $1, user_id, type, source_format, target_format, status, input_size, output_size,
           duration_ms, created_at, completed_at, $2, 'pending'
         FROM transformations WHERE stored_file_key = $3`,
        [randomUUID(), `transformations/${file}`, `transformations/${name}`],
      );
    }
    const write = jest.spyOn(storage, 'write');

    expect(await tick()).toMatchObject({ available: total, retry: 0 });

    expect(write).toHaveBeenCalledTimes(total);
    expect(await kept()).toEqual([]);
  });

  describe('a crash', () => {
    it('after the upload, before the row is updated: the next pass finishes', async () => {
      const res = await convert('true');
      const { stored_file_key: key } = await row();
      await storage.write(key, res.rawPayload, 'application/json');

      expect(await tick()).toMatchObject({ available: 1 });
      expect((await row()).storage_status).toBe('available');
    });

    it('after the row is updated: only the local copy is removed', async () => {
      const res = await convert('true');
      const { stored_file_key: key } = await row();
      await storage.write(key, res.rawPayload, 'application/json');
      await db.query(
        `UPDATE transformations SET storage_status = 'available',
           stored_file_until = now() + interval '1 day'`,
      );

      const write = jest.spyOn(storage, 'write');
      await makeOld();

      expect(await tick()).toMatchObject({ available: 0, discarded: 1 });
      expect(write).not.toHaveBeenCalled();
      expect(await kept()).toEqual([]);
      expect(await stored(key)).toEqual(res.rawPayload);
    });
  });

  describe('the account is deleted', () => {
    it('during the upload: the new object does not survive', async () => {
      await convert('true');
      const { stored_file_key: key } = await row();
      const write = storage.write.bind(storage) as StorageAdapter['write'];
      jest.spyOn(storage, 'write').mockImplementation(async (...args) => {
        await db.query('DELETE FROM transformations'); // the eraser, which found no object yet
        return write(...args);
      });

      expect(await tick()).toMatchObject({ discarded: 1, available: 0 });

      expect(await stored(key)).toBeNull();
      expect(await kept()).toEqual([]);
    });

    it('before the upload: the copy goes after a grace period, or a retry if storage is down', async () => {
      await convert('true');
      await db.query('DELETE FROM transformations');
      const [name] = await kept();
      expect(await tick()).toMatchObject({ discarded: 0 });
      expect(await kept()).toEqual([name]);

      await makeOld();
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
