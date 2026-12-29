import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';

import { Logger } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { StorageAdapter } from '@/core/storage/storage.adapter';
import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { grantPermission, seedRbac } from './e2e/rbac';

interface Account {
  id: string;
  token: string;
}
interface Page {
  items: { id: string }[];
  nextCursor: string | null;
}

/** `/admin/users/{userId}/transformations/history` and its download (history doc 1.3.3, storage doc 1.3.3). */
describe("another user's transformations (e2e, update plan step 6)", () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let storage: StorageAdapter;
  let keys: string[];
  let admin: Account; // every action
  let user: Account; // role `user`: no `*_any`
  let other: Account;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
    storage = app.get(StorageAdapter);
  });
  afterAll(async () => {
    await app.close();
    await rm(process.env.TRANSFORM_TEMP_DIR!, { recursive: true, force: true });
  });

  async function registerAndLogin(): Promise<Account> {
    const payload = {
      email: `admin-history-${randomUUID()}@example.com`,
      password: 'correct horse 42',
    };
    const post = (url: string) => app.inject({ method: 'POST', url, payload });
    const { id } = (await post('/auth/register')).json<{ id: string }>();
    const token = (await post('/auth/login')).cookies.find(
      ({ name }) => name === 'access_token',
    )!.value;
    return { id, token };
  }

  beforeEach(async () => {
    keys = [];
    await resetDatabase(app);
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    });
    admin = await registerAndLogin();
    user = await registerAndLogin();
    other = await registerAndLogin();
    await seedRbac(app, admin.id);
    await app.get(TransformationPermissionSeeder).run();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all(keys.map((key) => storage.delete(key)));
  });

  const get = (path: string, token: string | null = admin.token) =>
    app.inject({
      method: 'GET',
      url: `/admin/users/${path}`,
      cookies: token ? { access_token: token } : {},
    });
  const historyOf = (userId: string, query = '', token = admin.token) =>
    get(`${userId}/transformations/history?${query}`, token);
  const fileOf = (userId: string, itemId: string, token = admin.token) =>
    get(`${userId}/transformations/history/${itemId}/download`, token);

  /** A finished conversion with its saved file. */
  const add = async (owner: string, createdAt = '2026-01-01T00:00:00Z') => {
    const id = randomUUID();
    const key = `transformations/${id}.json`;
    keys.push(key);
    await storage.write(key, Buffer.from('{"a":1}'), 'application/json');
    await db.query(
      `INSERT INTO transformations (id, user_id, type, source_format, target_format, status,
         input_size, output_size, duration_ms, created_at, completed_at, stored_file_key,
         storage_status, stored_file_until)
       VALUES ($1, $2, 'file', 'csv', 'json', 'success', 1, 7, 1, $3, $3, $4,
         'available', now() + interval '1 day')`,
      [id, owner, createdAt, key],
    );
    return id;
  };
  const only = async (account: Account, action: string) => {
    await db.query('DELETE FROM user_roles WHERE user_id = $1', [account.id]);
    await grantPermission(app, account.id, 'transformations', action);
  };

  it("history: that user's rows only, with filters and pages like the own one", async () => {
    const older = await add(user.id, '2026-01-01T00:00:00Z');
    const newer = await add(user.id, '2026-01-02T00:00:00Z');
    await add(other.id);
    await add(admin.id);

    const first = (await historyOf(user.id, 'type=file&limit=1')).json<Page>();
    const second = (
      await historyOf(user.id, `type=file&limit=1&cursor=${first.nextCursor}`)
    ).json<Page>();

    expect(first.items.map(({ id }) => id)).toEqual([newer]);
    expect(second.items.map(({ id }) => id)).toEqual([older]);
    expect(second.nextCursor).toBeNull();
    expect((await historyOf(user.id, 'type=image')).json()).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it('download: the file of that user, as an attachment', async () => {
    const res = await fileOf(user.id, await add(user.id));

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('{"a":1}');
    expect(res.headers).toMatchObject({
      'content-disposition': 'attachment; filename="converted.json"',
      'x-content-type-options': 'nosniff',
    });
  });

  describe('access', () => {
    it('no session → 401', async () => {
      const path = `${user.id}/transformations/history`;
      expect((await get(path, null)).statusCode).toBe(401);
      expect(
        (await get(`${path}/${randomUUID()}/download`, null)).statusCode,
      ).toBe(401);
    });

    it('without the _any action: the same 403 for an existing, an unknown and an impossible user, and for the own id', async () => {
      const item = await add(other.id);
      const bodies = new Set<string>();

      for (const id of [other.id, randomUUID(), 'abc', 'a.b', user.id]) {
        for (const res of [
          await historyOf(id, 'limit=0', user.token), // also before the parameters are checked
          await fileOf(id, item, user.token),
        ]) {
          expect(res.statusCode).toBe(403);
          expect(res.json()).toMatchObject({ code: 'permission_denied' });
          bodies.add(res.json<{ message: string }>().message);
        }
      }
      expect(bodies.size).toBe(1);
    });

    it('each action opens its own route only; `history` and `download` are not needed', async () => {
      const item = await add(other.id);

      await only(user, 'history_any');
      expect((await historyOf(other.id, '', user.token)).statusCode).toBe(200);
      expect((await fileOf(other.id, item, user.token)).statusCode).toBe(403);

      await only(user, 'download_any');
      expect((await historyOf(other.id, '', user.token)).statusCode).toBe(403);
      expect((await fileOf(other.id, item, user.token)).statusCode).toBe(200);
    });
  });

  it.each(['unknown', 'abc'])('user %s → 404', async (name) => {
    const id = name === 'unknown' ? randomUUID() : name;
    for (const res of [
      await historyOf(id),
      await fileOf(id, await add(user.id)),
    ]) {
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ code: 'not_found' });
    }
  });

  it('an item of a different user than the path says → 404, like an unknown one', async () => {
    const item = await add(other.id);

    const wrong = await fileOf(user.id, item);
    const unknown = await fileOf(user.id, randomUUID());

    expect(wrong.statusCode).toBe(404);
    expect(wrong.json()).toEqual(unknown.json());
  });

  it('impossible ids and unknown parameters → 400', async () => {
    for (const res of [
      await historyOf('a.b'),
      await historyOf(user.id, `userId=${other.id}`),
      await fileOf(user.id, 'a.b'),
      await get(
        `${user.id}/transformations/history/${randomUUID()}/download?userId=${other.id}`,
      ),
    ]) {
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad_request' });
    }
  });

  describe('rate limit', () => {
    beforeEach(() =>
      overrideConfig(app, {
        REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
        LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
        TRANSFORM_HISTORY_RATE_LIMIT: '3',
      }),
    );
    const own = (token: string, query = '') =>
      app.inject({
        method: 'GET',
        url: `/api/transformations/history?${query}`,
        cookies: { access_token: token },
      });

    it('own and admin reads share one budget; then both answer 429 with Retry-After', async () => {
      expect((await own(admin.token)).statusCode).toBe(200);
      expect((await historyOf(user.id)).statusCode).toBe(200);
      expect((await historyOf(other.id)).statusCode).toBe(200);

      for (const res of [await own(admin.token), await historyOf(user.id)]) {
        expect(res.statusCode).toBe(429);
        expect(res.json()).toMatchObject({ code: 'rate_limit_exceeded' });
        const retryAfter = Number(res.headers['retry-after']);
        expect(retryAfter).toBeGreaterThan(0);
        expect(retryAfter).toBeLessThanOrEqual(60);
      }
    });

    it('is per caller, and does not count downloads', async () => {
      const item = await add(user.id);
      for (let i = 0; i < 4; i++) await own(user.token);
      expect((await own(user.token)).statusCode).toBe(429);

      expect((await own(other.token)).statusCode).toBe(200);
      const file = await app.inject({
        method: 'GET',
        url: `/api/transformations/history/${item}/download`,
        cookies: { access_token: user.token },
      });
      expect(file.statusCode).toBe(200);
    });

    it('a 403 costs nothing; a 400 does: bad requests are no way around the limit', async () => {
      for (let i = 0; i < 5; i++) {
        expect((await historyOf(other.id, '', user.token)).statusCode).toBe(
          403,
        );
      }
      for (let i = 0; i < 3; i++) {
        expect((await own(user.token, 'limit=0')).statusCode).toBe(400);
      }
      expect((await own(user.token)).statusCode).toBe(429);
    });
  });

  it('the log says who read whose data, never a filter value, the cursor or the key', async () => {
    const id = await add(user.id);
    const lines: string[] = [];
    jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((m: unknown) => void lines.push(String(m)));

    await historyOf(user.id, 'status=success&sourceFormat=csv');
    await historyOf(user.id, 'cursor=abc');
    await fileOf(user.id, id);
    await fileOf(user.id, admin.id);

    const who = `actorUserId=${admin.id} scope=any targetUserId=${user.id}`;
    expect(
      lines
        .filter((line) => line.startsWith('transformation'))
        .map((line) => line.replace(/durationMs=\d+$/, 'durationMs=N')),
    ).toEqual([
      `transformations.history ${who} filters=sourceFormat,status limit=20 count=1 result=success durationMs=N`,
      `transformations.history ${who} filters=none limit=20 count=none result=invalid_cursor durationMs=N`,
      `transformation.download ${who} transformationId=${id} size=7 result=success durationMs=N`,
      `transformation.download ${who} transformationId=${admin.id} size=none result=not_found durationMs=N`,
    ]);
  });
});
