import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { StorageAdapter } from '@/core/storage/storage.adapter';
import {
  RETENTION_BATCH_SIZE,
  RETENTION_ROW_BATCH_SIZE,
  TransformationRetention,
} from '@/modules/transformations/history/transformation.retention';
import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

/** Files and history rows past their time, with real files and real Postgres (update plan, step 10). */
describe('transformation retention (e2e)', () => {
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

  const tick = () => app.get(TransformationRetention).tick();

  /**
   * A saved result whose file period ended `ago` (negative = still to come), with its file. The conversion
   * itself is `age` old: by default young enough to stay in the history.
   */
  const add = async (
    ago: string,
    status = 'available',
    age = '10 days',
    userId = user.id,
  ) => {
    const id = randomUUID();
    const key = `transformations/${id}.json`;
    keys.push(key);
    await storage.write(key, Buffer.from('{}'), 'application/json');
    await db.query(
      `INSERT INTO transformations (id, user_id, type, source_format, target_format, status,
         input_size, output_size, duration_ms, created_at, completed_at, stored_file_key, storage_status,
         stored_file_until, storage_error_code)
       VALUES ($1, $2, 'file', 'csv', 'json', 'success', 1, 2, 1,
         now() - $6::interval, now() - $6::interval, $4, $5,
         CASE WHEN $5::transformation_storage_status = 'available' THEN now() - $3::interval END,
         CASE WHEN $5::transformation_storage_status = 'error' THEN 'storage_unavailable' END)`,
      [id, userId, ago, key, status, age],
    );
    return { id, key };
  };
  const stateOf = async (id: string) => {
    const [row] = await db.query<
      { storage_status: string; stored_file_key: string | null }[]
    >(
      `SELECT storage_status, stored_file_key, stored_file_until FROM transformations WHERE id = $1`,
      [id],
    );
    return row;
  };
  const hasFile = async (key: string) => {
    const found = await storage.read(key);
    if (found.status === 'found') found.stream.destroy();
    return found.status === 'found';
  };
  /** `count` conversions without a saved file. */
  const addPlain = async (age: string, count = 1, userId = user.id) => {
    const rows = await db.query<{ id: string }[]>(
      `INSERT INTO transformations (id, user_id, type, source_format, target_format, status,
         input_size, error_code, duration_ms, created_at, completed_at)
       SELECT gen_random_uuid(), $1, 'file', 'csv', 'json', 'error', 1, 'invalid_syntax', 1,
         now() - $2::interval, now() - $2::interval
       FROM generate_series(1, $3::int)
       RETURNING id`,
      [userId, age, count],
    );
    return rows[0].id;
  };
  const exists = async (id: string) => (await stateOf(id)) !== undefined;
  const CLEARED = {
    storage_status: 'not_requested',
    stored_file_key: null,
    stored_file_until: null,
  };

  it('past its time: the file is gone, the conversion stays in the history, the download says 404', async () => {
    const { id, key } = await add('1 minute');

    expect(await tick()).toEqual({ files: 1, rows: 0, skipped: 0 });

    expect(await hasFile(key)).toBe(false);
    expect(await stateOf(id)).toEqual(CLEARED);
    const get = (url: string) =>
      app.inject({
        method: 'GET',
        url: `/api/transformations/history${url}`,
        cookies: { access_token: user.token },
      });
    expect((await get('')).json()).toMatchObject({
      items: [{ id, status: 'success', storageStatus: 'not_requested' }],
    });
    expect((await get(`/${id}/download`)).statusCode).toBe(404);
    expect(await tick()).toEqual({ files: 0, rows: 0, skipped: 0 });
  });

  it('one minute before its time: untouched', async () => {
    const { id, key } = await add('-1 minute');

    expect(await tick()).toEqual({ files: 0, rows: 0, skipped: 0 });

    expect(await hasFile(key)).toBe(true);
    expect(await stateOf(id)).toMatchObject({ storage_status: 'available' });
  });

  it('its time has passed, but the job has not run yet → the download already says 404', async () => {
    const { id, key } = await add('1 second');

    const res = await app.inject({
      method: 'GET',
      url: `/api/transformations/history/${id}/download`,
      cookies: { access_token: user.token },
    });

    expect(res.statusCode).toBe(404);
    expect(await hasFile(key)).toBe(true);
  });

  it.each(['pending', 'error'])(
    '%s has no expiry: untouched',
    async (status) => {
      const { id, key } = await add('91 days', status);

      expect(await tick()).toEqual({ files: 0, rows: 0, skipped: 0 });

      expect(await hasFile(key)).toBe(true);
      expect(await stateOf(id)).toMatchObject({
        storage_status: status,
        stored_file_key: key,
      });
    },
  );

  it('the file is already gone, as after a crash → the row is finished', async () => {
    const { id, key } = await add('91 days');
    await storage.delete(key);

    expect(await tick()).toEqual({ files: 1, rows: 0, skipped: 0 });
    expect(await stateOf(id)).toEqual(CLEARED);
  });

  it('two runs at the same time do not disturb each other', async () => {
    const { id } = await add('91 days');

    await Promise.all([tick(), tick()]);

    expect(await stateOf(id)).toEqual(CLEARED);
  });

  describe('history rows (90 days from created_at)', () => {
    const BEFORE = '89 days 23 hours 59 minutes';
    const AFTER = '90 days 1 minute';

    it('one minute before the limit: rows and files stay', async () => {
      const plain = await addPlain(BEFORE);
      const saved = await add('-1 minute', 'available', BEFORE);
      const failed = await add('0', 'error', BEFORE);

      expect(await tick()).toEqual({ files: 0, rows: 0, skipped: 0 });

      expect(await exists(plain)).toBe(true);
      for (const { id, key } of [saved, failed]) {
        expect(await exists(id)).toBe(true);
        expect(await hasFile(key)).toBe(true);
      }
    });

    it('one minute after: every kind of row goes, with its file', async () => {
      const plain = await addPlain(AFTER);
      // Both periods are over: the file pass clears it, the row pass deletes it, in the same run.
      const expired = await add('1 minute', 'available', AFTER);
      // The history period was shortened after the file was saved.
      const available = await add('-10 days', 'available', AFTER);
      // Its upload was given up, but had arrived after all.
      const failed = await add('0', 'error', AFTER);

      expect(await tick()).toEqual({ files: 1, rows: 4, skipped: 0 });

      expect(await exists(plain)).toBe(false);
      for (const { id, key } of [expired, available, failed]) {
        expect(await exists(id)).toBe(false);
        expect(await hasFile(key)).toBe(false);
      }
      expect(await tick()).toEqual({ files: 0, rows: 0, skipped: 0 });
    });

    it('the period comes from the configuration', async () => {
      overrideConfig(app, { TRANSFORM_HISTORY_RETENTION_DAYS: '7' });
      const old = await addPlain('7 days 1 minute');
      const young = await addPlain('6 days 23 hours');

      expect(await tick()).toEqual({ files: 0, rows: 1, skipped: 0 });

      expect(await exists(old)).toBe(false);
      expect(await exists(young)).toBe(true);
    });

    it("only the age decides: another user's younger history is untouched", async () => {
      const other = (
        await app.inject({
          method: 'POST',
          url: '/auth/register',
          payload: {
            email: `other-${randomUUID()}@example.com`,
            password: 'correct horse 42',
          },
        })
      ).json<{ id: string }>().id;
      const mine = await add('0', 'error', AFTER);
      const theirs = await add('-1 day', 'available', '10 days', other);
      const theirPlain = await addPlain('10 days', 1, other);

      expect(await tick()).toEqual({ files: 0, rows: 1, skipped: 0 });

      expect(await exists(mine.id)).toBe(false);
      expect(await exists(theirs.id)).toBe(true);
      expect(await hasFile(theirs.key)).toBe(true);
      expect(await exists(theirPlain)).toBe(true);
    });

    it('the file is already gone, as after a crash → the row goes', async () => {
      const { id, key } = await add('0', 'error', AFTER);
      await storage.delete(key);

      expect(await tick()).toEqual({ files: 0, rows: 1, skipped: 0 });
      expect(await exists(id)).toBe(false);
    });

    it('pending belongs to the uploader: untouched, however old', async () => {
      const { id, key } = await add('0', 'pending', AFTER);

      expect(await tick()).toEqual({ files: 0, rows: 0, skipped: 0 });

      expect(await exists(id)).toBe(true);
      expect(await hasFile(key)).toBe(true);
    });

    it('more rows than one batch, two runs at the same time: all go', async () => {
      const total = RETENTION_ROW_BATCH_SIZE + 5;
      await addPlain(AFTER, total);

      const runs = await Promise.all([tick(), tick()]);
      // A run that lost the race for a batch may stop early; together they never count a row twice.
      const last = await tick();

      expect(runs[0].rows + runs[1].rows + last.rows).toBe(total);
      expect(await db.query('SELECT id FROM transformations')).toEqual([]);
    });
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

      expect(await tick()).toEqual({ files: total, rows: 0, skipped: 1 });
      expect(await stateOf(stuck.id)).toMatchObject({
        storage_status: 'available',
        stored_file_key: stuck.key,
      });

      spy.mockRestore();
      expect(await tick()).toEqual({ files: 1, rows: 0, skipped: 0 });
      expect(await hasFile(stuck.key)).toBe(false);
    });

    it('storage is down: stops after one batch, and no row changes', async () => {
      for (let i = 0; i < RETENTION_BATCH_SIZE + 5; i++) await add('100 days');
      const spy = refuse(() => true);

      expect(await tick()).toEqual({
        files: 0,
        rows: 0,
        skipped: RETENTION_BATCH_SIZE,
      });

      expect(spy).toHaveBeenCalledTimes(RETENTION_BATCH_SIZE);
      const [{ n }] = await db.query<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM transformations WHERE storage_status = 'available'`,
      );
      expect(n).toBe(RETENTION_BATCH_SIZE + 5);
    });

    it('storage is down: old rows keep their file and key, rows without a file still go', async () => {
      const { id, key } = await add('0', 'error', '91 days');
      const plain = await addPlain('91 days');
      const spy = refuse(() => true);

      expect(await tick()).toEqual({ files: 0, rows: 1, skipped: 1 });
      expect(await exists(plain)).toBe(false);
      expect(await stateOf(id)).toMatchObject({ stored_file_key: key });

      spy.mockRestore();
      expect(await tick()).toEqual({ files: 0, rows: 1, skipped: 0 });
      expect(await exists(id)).toBe(false);
      expect(await hasFile(key)).toBe(false);
    });
  });
});
