import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import {
  type ClientRequest,
  get as httpGet,
  type IncomingMessage,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import { Logger } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { StorageAdapter } from '@/core/storage/storage.adapter';
import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';
import { SavedResultUploader } from '@/modules/transformations/saving/saved-result.uploader';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

interface Account {
  id: string;
  token: string;
}

/** `GET /api/transformations/history/{itemId}/download` (plan D4). */
describe('downloading a saved result (e2e, step D4)', () => {
  jest.setTimeout(30_000);

  let app: NestFastifyApplication;
  let db: DataSource;
  let storage: StorageAdapter;
  let admin: Account; // every action, so also download_any
  let user: Account; // download, but not download_any
  let other: Account;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
    storage = app.get(StorageAdapter);
    await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => {
    await app.close();
    await rm(process.env.TRANSFORM_TEMP_DIR!, { recursive: true, force: true });
  });

  async function registerAndLogin(): Promise<Account> {
    const payload = {
      email: `download-${randomUUID()}@example.com`,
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
    // Deleted before the response is sent, or right after the client has left.
    const jobs = async () =>
      (await readdir(process.env.TRANSFORM_TEMP_DIR!)).filter(
        (name) => name !== 'kept',
      );
    for (let i = 0; i < 50 && (await jobs()).length > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await jobs()).toEqual([]);
  });

  const urlOf = (id: string, query = '') =>
    `/api/transformations/history/${id}/download${query}`;
  const download = (
    id: string,
    { token = user.token as string | null, query = '' } = {},
  ) =>
    app.inject({
      method: 'GET',
      url: urlOf(id, query),
      cookies: token ? { access_token: token } : {},
    });

  /** A row in the given state; for `stored` also its file. */
  const add = async (owner: string, status: string | null) => {
    const id = randomUUID();
    const key =
      status && status !== 'expired' ? `transformations/${id}.json` : null;
    if (key && status === 'stored') {
      await storage.write(key, Buffer.from('{"a":1}'), 'application/json');
    }
    await db.query(
      `INSERT INTO transformations (id, user_id, type, source_format, target_format, status,
         input_size, output_size, duration_ms, created_at, completed_at, storage_key, storage_status)
       VALUES ($1, $2, 'file', 'csv', 'json', 'success', 1, 7, 1, now(), now(), $3, $4)`,
      [id, owner, key, status],
    );
    return id;
  };

  it('convert with save=true → upload → history → download: the same file and headers', async () => {
    const form = new FormData();
    form.append('file', new Blob(['a\n1\n'], { type: 'text/csv' }), 'x.csv');
    form.append('targetFormat', 'yaml');
    form.append('save', 'true');
    const body = new Response(form);
    const converted = await app.inject({
      method: 'POST',
      url: '/api/convert',
      cookies: { access_token: user.token },
      payload: Buffer.from(await body.arrayBuffer()),
      headers: { 'content-type': body.headers.get('content-type')! },
    });
    expect(converted.statusCode).toBe(200);
    await app.get(SavedResultUploader).tick();
    const history = await app.inject({
      method: 'GET',
      url: '/api/transformations/history',
      cookies: { access_token: user.token },
    });
    const [item] = history.json<{ items: { id: string }[] }>().items;

    const res = await download(item.id);

    expect(res.statusCode).toBe(200);
    expect(res.rawPayload).toEqual(converted.rawPayload);
    for (const name of [
      'content-type',
      'content-length',
      'content-disposition',
      'x-content-type-options',
      'cache-control',
    ]) {
      expect(res.headers[name]).toBe(converted.headers[name]);
    }
    expect(res.headers).toMatchObject({
      'content-type': 'application/yaml; charset=utf-8',
      'content-disposition': 'attachment; filename="converted.yaml"',
      'cache-control': 'private, no-store',
    });
  });

  it.each([
    ['pending', 409, 'conflict'],
    ['expired', 410, 'gone'],
    ['failed', 404, 'not_found'],
    [null, 404, 'not_found'],
  ])('storage status %s → %i %s', async (status, http, code) => {
    const res = await download(await add(user.id, status));

    expect(res.statusCode).toBe(http);
    expect(res.json()).toMatchObject({ code });
  });

  describe('access', () => {
    it('no session → 401', async () => {
      const res = await download(randomUUID(), { token: null });
      expect(res.statusCode).toBe(401);
    });

    it('without transformations@download → 403, even for the own file', async () => {
      const id = await add(user.id, 'stored');
      await db.query('DELETE FROM user_roles WHERE user_id = $1', [user.id]);
      await db.query('UPDATE rbac_policy_state SET version = version + 1');

      expect((await download(id)).statusCode).toBe(403);
    });

    it("another user's item answers exactly like an unknown one, also to an admin who did not name the user", async () => {
      const foreign = await add(other.id, 'stored');
      const unknown = await download(randomUUID());

      expect(unknown.statusCode).toBe(404);
      for (const res of [
        await download(foreign),
        await download('abc'),
        await download(foreign, { token: admin.token }),
      ]) {
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual(unknown.json());
      }
    });

    it('userId of another user without download_any → 403, whether the item exists or not', async () => {
      const foreign = await add(other.id, 'stored');

      for (const id of [foreign, randomUUID()]) {
        const res = await download(id, { query: `?userId=${other.id}` });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ code: 'permission_denied' });
      }
    });

    it('with download_any: the file of that user; a wrong or impossible userId → 404', async () => {
      const id = await add(user.id, 'stored');
      const as = (userId: string) =>
        download(id, { token: admin.token, query: `?userId=${userId}` });

      expect((await as(user.id)).body).toBe('{"a":1}');
      expect((await as(other.id)).statusCode).toBe(404);
      expect((await as('abc')).statusCode).toBe(404);
    });
  });

  it.each(['a.b', 'x'.repeat(129)])(
    'an impossible item id → 400',
    async (id) => {
      expect((await download(id)).statusCode).toBe(400);
    },
  );

  it('an unknown parameter → 400', async () => {
    const res = await download(randomUUID(), { query: '?inline=1' });
    expect(res.statusCode).toBe(400);
  });

  describe('storage', () => {
    it.each(['unavailable', 'not_found'] as const)(
      '%s → 503 with an error body; only a missing file is logged here, by id',
      async (status) => {
        const id = await add(user.id, 'stored');
        jest.spyOn(storage, 'read').mockResolvedValue({ status });
        const errors: string[] = [];
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation((m: unknown) => void errors.push(String(m)));

        const res = await download(id);

        expect(res.statusCode).toBe(503);
        expect(res.json()).toMatchObject({ code: 'service_unavailable' });
        expect(res.headers['content-disposition']).toBeUndefined();
        expect(errors).toEqual(
          status === 'not_found'
            ? [`transformation.file_missing transformationId=${id}`]
            : [],
        );
      },
    );

    const found = (stream: Readable, size: number) =>
      jest
        .spyOn(storage, 'read')
        .mockResolvedValue({ status: 'found', stream, size });

    it.each<[string, () => Readable]>([
      [
        'the connection to storage breaks halfway',
        () =>
          Readable.from(
            (function* () {
              yield Buffer.from('half');
              throw new Error('socket hang up at /bucket/secret-key');
            })(),
          ),
      ],
      ['storage sends less than it announced', () => Readable.from(['half'])],
    ])('%s → 503, not half a file', async (_name, make) => {
      const id = await add(user.id, 'stored');
      found(make(), 8);
      const errors: string[] = [];
      jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation((m: unknown) => void errors.push(String(m)));

      const res = await download(id);

      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'service_unavailable' });
      expect(errors).toEqual([
        `transformation.download_failed transformationId=${id} error=Error`,
      ]);
    });

    const request = (id: string) =>
      httpGet({
        host: '127.0.0.1',
        port: (app.getHttpServer().address() as AddressInfo).port,
        path: urlOf(id),
        headers: { cookie: `access_token=${user.token}` },
      }).on('error', () => undefined); // broken by us
    const closed = (stream: Readable) =>
      new Promise<void>((resolve) =>
        stream.closed ? resolve() : stream.once('close', () => resolve()),
      );

    it('storage is finished before the client reads: a slow client cannot hit its timeout', async () => {
      const id = await add(user.id, 'stored');
      // Far more than the socket buffers hold.
      const size = 20 * 1024 * 1024;
      const stream = Readable.from([Buffer.alloc(size)]);
      found(stream, size);

      const req = request(id);
      const res = await new Promise<IncomingMessage>((resolve) =>
        req.once('response', resolve),
      );

      expect(stream.closed).toBe(true);
      expect((await buffer(res)).length).toBe(size);
    });

    it('the client leaves while the file is being fetched → the storage stream is closed, no error is logged', async () => {
      const id = await add(user.id, 'stored');
      const errors = jest.spyOn(Logger.prototype, 'error');
      let req: ClientRequest | undefined = undefined;
      // Never ends by itself.
      const stream = new Readable({
        read() {
          req?.destroy();
          setTimeout(() => this.push('x'), 10);
        },
      });
      found(stream, 1e9);
      req = request(id);

      await closed(stream);
      expect(errors).not.toHaveBeenCalled();
    });
  });

  it('logs one line: ids, scope and size, never the key', async () => {
    const id = await add(user.id, 'stored');
    const lines: string[] = [];
    jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((m: unknown) => void lines.push(String(m)));

    await download(id, { token: admin.token, query: `?userId=${user.id}` });

    expect(lines.filter((l) => l.startsWith('transformation.'))).toEqual([
      `transformation.download actorUserId=${admin.id} transformationId=${id} scope=any size=7`,
    ]);
  });
});
