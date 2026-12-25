import { randomUUID } from 'node:crypto';
import { access, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { StorageAdapter } from '@/core/storage/storage.adapter';
import { OrphanUploadReconciler } from '@/modules/users/jobs/orphan-upload.reconciler';
import { StorageCleanupWorker } from '@/modules/users/jobs/storage-cleanup.worker';
import { pngOf } from '@/modules/users/photo/photo-fixtures';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

const STORAGE_ROOT = process.env.STORAGE_LOCAL_ROOT!;

/**
 * The cleanup worker and the orphan reconciler against real Postgres and a real (temp) directory
 * (update doc 1.6, plan Step A10). JOBS_ENABLED=false in e2e: nothing runs on a timer, each test
 * calls `tick()` itself.
 */
describe('Storage cleanup worker + orphan reconciler (e2e, update Step A10)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let worker: StorageCleanupWorker;
  let reconciler: OrphanUploadReconciler;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
    worker = app.get(StorageCleanupWorker);
    reconciler = app.get(OrphanUploadReconciler);
  });
  afterAll(async () => {
    await app.close();
    await rm(STORAGE_ROOT, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await rm(STORAGE_ROOT, { recursive: true, force: true });
    await resetDatabase(app);
  });
  afterEach(() => jest.restoreAllMocks());

  const newKey = () => `photos/${randomUUID().replace(/-/g, '')}.webp`;

  /** Writes an object directly; `ageMs` backdates its mtime (what `listOlderThan` reads). */
  const putObject = async (key: string, ageMs = 0) => {
    const path = join(STORAGE_ROOT, key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'bytes');
    if (ageMs) {
      const when = new Date(Date.now() - ageMs);
      await utimes(path, when, when);
    }
  };
  const exists = (key: string) =>
    access(join(STORAGE_ROOT, key)).then(
      () => true,
      () => false,
    );

  const queueJob = async (key: string, extra = '') =>
    (
      await db
        .query<
          { id: string }[]
        >(`INSERT INTO storage_cleanup_jobs (object_key, reason) VALUES ($1, 'photo_replaced') RETURNING id`, [key])
        .then(async (rows) => {
          if (extra)
            await db.query(
              `UPDATE storage_cleanup_jobs SET ${extra} WHERE id = $1`,
              [rows[0].id],
            );
          return rows;
        })
    )[0].id;

  const job = async (id: string) =>
    (
      await db.query<
        {
          status: string;
          attempts: number;
          next_attempt_at: Date | null;
          last_error_code: string | null;
        }[]
      >(
        'SELECT status, attempts, next_attempt_at, last_error_code FROM storage_cleanup_jobs WHERE id = $1',
        [id],
      )
    )[0];

  /** Makes a queued job due again (as if the 1-minute pause had passed). */
  const makeDue = (id: string) =>
    db.query(
      `UPDATE storage_cleanup_jobs SET next_attempt_at = now() - interval '1 second' WHERE id = $1`,
      [id],
    );

  const userWithPhoto = async (key: string) => {
    await db.query(
      `INSERT INTO users (email, password_hash, status, photo_key) VALUES ($1, 'x', 'active', $2)`,
      [`w-${randomUUID()}@example.com`, key],
    );
  };

  describe('StorageCleanupWorker.tick()', () => {
    it('a due job → the object is deleted, the job succeeded, next_attempt_at cleared', async () => {
      const key = newKey();
      await putObject(key);
      const id = await queueJob(key);

      const summary = await worker.tick();

      expect(summary).toMatchObject({ claimed: 1, succeeded: 1 });
      expect(await exists(key)).toBe(false);
      expect(await job(id)).toEqual({
        status: 'succeeded',
        attempts: 1,
        next_attempt_at: null,
        last_error_code: null,
      });
    });

    it('the object is already gone → succeeded (not_found counts as success)', async () => {
      const id = await queueJob(newKey());

      await worker.tick();

      expect((await job(id)).status).toBe('succeeded');
    });

    it('storage unavailable → retried after 1 minute, failed after the 5th run', async () => {
      const key = newKey();
      await putObject(key);
      const id = await queueJob(key);
      jest
        .spyOn(app.get(StorageAdapter), 'delete')
        .mockResolvedValue({ status: 'unavailable' });

      await worker.tick();
      const first = await job(id);
      expect(first).toMatchObject({
        status: 'queued',
        attempts: 1,
        last_error_code: 'storage_unavailable',
      });
      const pause = first.next_attempt_at!.getTime() - Date.now();
      expect(pause).toBeGreaterThan(50_000);
      expect(pause).toBeLessThanOrEqual(60_000);

      // Not due yet: the next pass leaves it alone.
      expect((await worker.tick()).claimed).toBe(0);

      for (let run = 2; run <= 5; run++) {
        await makeDue(id);
        await worker.tick();
      }
      expect(await job(id)).toEqual({
        status: 'failed',
        attempts: 5,
        next_attempt_at: null,
        last_error_code: 'storage_unavailable',
      });
      expect(await exists(key)).toBe(true);
    });

    it('a key a profile still points at → failed still_referenced, the object is kept', async () => {
      const key = newKey();
      await putObject(key);
      await userWithPhoto(key);
      const id = await queueJob(key);

      await worker.tick();

      expect(await job(id)).toMatchObject({
        status: 'failed',
        last_error_code: 'still_referenced',
      });
      expect(await exists(key)).toBe(true);
    });

    it('a job a crash left queued after its 5th run → failed attempts_exhausted, never claimed again', async () => {
      const id = await queueJob(newKey(), 'attempts = 5');
      const del = jest.spyOn(app.get(StorageAdapter), 'delete');

      const summary = await worker.tick();

      expect(summary).toMatchObject({ claimed: 0, failed: 1 });
      expect(await job(id)).toMatchObject({
        status: 'failed',
        last_error_code: 'attempts_exhausted',
      });
      expect(del).not.toHaveBeenCalled();
    });

    it('two workers at once never take the same job (SKIP LOCKED)', async () => {
      const ids = await Promise.all(
        Array.from({ length: 6 }, async () => {
          const key = newKey();
          await putObject(key);
          return queueJob(key);
        }),
      );

      const [a, b] = await Promise.all([worker.tick(), worker.tick()]);

      expect(a.claimed + b.claimed).toBe(6);
      for (const id of ids) expect((await job(id)).attempts).toBe(1);
    });
  });

  describe('OrphanUploadReconciler.tick()', () => {
    const HOUR = 60 * 60 * 1000;

    it('queues only old, unreferenced, not-yet-queued objects under photos/', async () => {
      const orphan = newKey();
      const young = newKey();
      const referenced = newKey();
      const alreadyQueued = newKey();
      const otherPrefix = `users/${randomUUID()}/legacy.webp`;
      await putObject(orphan, 2 * HOUR);
      await putObject(young, 10 * 60 * 1000);
      await putObject(referenced, 2 * HOUR);
      await putObject(alreadyQueued, 2 * HOUR);
      await putObject(otherPrefix, 2 * HOUR);
      await userWithPhoto(referenced);
      await queueJob(alreadyQueued);

      const summary = await reconciler.tick();

      expect(summary).toEqual({
        listed: 3,
        queued: 1,
        storageUnavailable: false,
      });
      const rows = await db.query<{ object_key: string; reason: string }[]>(
        `SELECT object_key, reason FROM storage_cleanup_jobs WHERE reason = 'orphan_upload'`,
      );
      expect(rows).toEqual([{ object_key: orphan, reason: 'orphan_upload' }]);

      // Then the worker deletes it, and only it.
      await worker.tick();
      expect(await exists(orphan)).toBe(false);
      expect(await exists(referenced)).toBe(true);
      expect(await exists(young)).toBe(true);
    });

    it('a second pass queues nothing new (ON CONFLICT DO NOTHING)', async () => {
      await putObject(newKey(), 2 * HOUR);
      await reconciler.tick();

      expect((await reconciler.tick()).queued).toBe(0);
    });

    it('storage unavailable → nothing queued, reported', async () => {
      jest
        .spyOn(app.get(StorageAdapter), 'listOlderThan')
        .mockResolvedValue({ status: 'unavailable' });

      expect(await reconciler.tick()).toEqual({
        listed: 0,
        queued: 0,
        storageUnavailable: true,
      });
    });
  });

  it('end to end: replacing a photo over HTTP, then one worker pass, removes the old object', async () => {
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    });
    const email = `w-${randomUUID()}@example.com`;
    const reg = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email, password: 'correct horse 42' },
    });
    const id = reg.json<{ id: string }>().id;
    await seedRbac(app, id);
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: 'correct horse 42' },
    });
    const token = login.cookies.find((c) => c.name === 'access_token')!.value;
    const upload = async () => {
      const boundary = 'b0undary';
      const payload = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`,
        ),
        await pngOf(64, 64),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const res = await app.inject({
        method: 'PUT',
        url: `/users/${id}/photo`,
        cookies: { access_token: token },
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(res.statusCode).toBe(200);
    };
    const photoKey = async () =>
      (
        await db.query<{ photo_key: string }[]>(
          'SELECT photo_key FROM users WHERE id = $1',
          [id],
        )
      )[0].photo_key;

    await upload();
    const oldKey = await photoKey();
    await upload();

    expect(await exists(oldKey)).toBe(true);
    await worker.tick();
    expect(await exists(oldKey)).toBe(false);
    expect(await exists(await photoKey())).toBe(true);
  });
});
