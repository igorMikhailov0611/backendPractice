import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { StorageAdapter } from '@/core/storage/storage.adapter';
import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';
import {
  RETENTION_BATCH_SIZE,
  SavedResultRetention,
} from '@/modules/transformations/saving/saved-result.retention';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

/** Saved files older than 90 days, with real files and real Postgres (plan D5). */
describe('retention of saved results (e2e, step D5)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let storage: StorageAdapter;
  let user: { id: string; token: string };
  let keys: string[];

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
    storage = app.get(StorageAdapter);
  });
  afterAll(() => app.close());

  beforeEach(async () => {
    keys = [];
    await resetDatabase(app);
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    });
    const payload = {
      email: `retention-${randomUUID()}@example.com`,
      password: 'correct horse 42',
    };
    const post = (url: string) => app.inject({ method: 'POST', url, payload });
    const { id } = (await post('/auth/register')).json<{ id: string }>();
    const token = (await post('/auth/login')).cookies.find(
      ({ name }) => name === 'access_token',
    )!.value;
    user = { id, token };
    await seedRbac(app, id);
    await app.get(TransformationPermissionSeeder).run();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all(keys.map((key) => storage.delete(key)));
  });

  const tick = () => app.get(SavedResultRetention).tick();

  /** A saved result that finished `age` ago, with its file. */
  const add = async (age: string, status = 'stored') => {
    const id = randomUUID();
    const key = `transformations/${id}.json`;
    keys.push(key);
    await storage.write(key, Buffer.from('{}'), 'application/json');
    await db.query(
      `INSERT INTO transformations (id, user_id, type, source_format, target_format, status,
         input_size, output_size, duration_ms, created_at, completed_at, storage_key, storage_status)
       VALUES ($1, $2, 'file', 'csv', 'json', 'success', 1, 2, 1,
         now() - $3::interval, now() - $3::interval, $4, $5)`,
      [id, user.id, age, key, status],
    );
    return { id, key };
  };
  const stateOf = async (id: string) => {
    const [row] = await db.query<
      { storage_status: string; storage_key: string | null }[]
    >('SELECT storage_status, storage_key FROM transformations WHERE id = $1', [
      id,
    ]);
    return row;
  };
  const hasFile = async (key: string) => {
    const found = await storage.read(key);
    if (found.status === 'found') found.stream.destroy();
    return found.status === 'found';
  };
  const EXPIRED = { storage_status: 'expired', storage_key: null };

  it('older than 90 days: the file is gone, the conversion stays in the history, the download says 410', async () => {
    const { id, key } = await add('90 days 1 minute');

    expect(await tick()).toEqual({ expired: 1, skipped: 0 });

    expect(await hasFile(key)).toBe(false);
    expect(await stateOf(id)).toEqual(EXPIRED);
    const get = (url: string) =>
      app.inject({
        method: 'GET',
        url: `/api/transformations/history${url}`,
        cookies: { access_token: user.token },
      });
    expect((await get('')).json()).toMatchObject({
      items: [{ id, status: 'success', storageStatus: 'expired' }],
    });
    expect((await get(`/${id}/download`)).statusCode).toBe(410);
    expect(await tick()).toEqual({ expired: 0, skipped: 0 });
  });

  it('one minute before 90 days: untouched', async () => {
    const { id, key } = await add('89 days 23 hours 59 minutes');

    expect(await tick()).toEqual({ expired: 0, skipped: 0 });

    expect(await hasFile(key)).toBe(true);
    expect(await stateOf(id)).toMatchObject({ storage_status: 'stored' });
  });

  it('a failed save: a file that arrived late is removed as well', async () => {
    const { id, key } = await add('91 days', 'failed');

    await tick();

    expect(await hasFile(key)).toBe(false);
    expect(await stateOf(id)).toEqual(EXPIRED);
  });

  it('a pending one belongs to the uploader: untouched', async () => {
    const { id, key } = await add('91 days', 'pending');

    expect(await tick()).toEqual({ expired: 0, skipped: 0 });

    expect(await hasFile(key)).toBe(true);
    expect(await stateOf(id)).toMatchObject({ storage_status: 'pending' });
  });

  it('the file is already gone, as after a crash → the row is finished', async () => {
    const { id, key } = await add('91 days');
    await storage.delete(key);

    expect(await tick()).toEqual({ expired: 1, skipped: 0 });
    expect(await stateOf(id)).toEqual(EXPIRED);
  });

  it('two runs at the same time do not disturb each other', async () => {
    const { id } = await add('91 days');

    await Promise.all([tick(), tick()]);

    expect(await stateOf(id)).toEqual(EXPIRED);
  });

  describe('storage problems', () => {
    /** Deletes nothing for these keys; the others really. */
    const refuse = (isRefused: (key: string) => boolean) => {
      const real = storage.delete.bind(storage) as StorageAdapter['delete'];
      return jest
        .spyOn(storage, 'delete')
        .mockImplementation((key) =>
          isRefused(key)
            ? Promise.resolve({ status: 'unavailable' })
            : real(key),
        );
    };

    it('files that cannot be deleted do not block the newer ones', async () => {
      const stuck = await add('200 days');
      const total = RETENTION_BATCH_SIZE + 5; // more than one batch
      for (let i = 0; i < total; i++) await add('100 days');
      const spy = refuse((key) => key === stuck.key);

      expect(await tick()).toEqual({ expired: total, skipped: 1 });
      expect(await stateOf(stuck.id)).toEqual({
        storage_status: 'stored',
        storage_key: stuck.key,
      });

      spy.mockRestore();
      expect(await tick()).toEqual({ expired: 1, skipped: 0 });
      expect(await hasFile(stuck.key)).toBe(false);
    });

    it('storage is down: stops after one batch, and nothing is marked expired', async () => {
      for (let i = 0; i < RETENTION_BATCH_SIZE + 5; i++) await add('100 days');
      const spy = refuse(() => true);

      expect(await tick()).toEqual({
        expired: 0,
        skipped: RETENTION_BATCH_SIZE,
      });

      expect(spy).toHaveBeenCalledTimes(RETENTION_BATCH_SIZE);
      const [{ n }] = await db.query<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM transformations WHERE storage_status = 'stored'`,
      );
      expect(n).toBe(RETENTION_BATCH_SIZE + 5);
    });
  });
});
