import { randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import {
  TransformationStatus,
  TransformationType,
} from '@/modules/transformations/history/transformation.entity';
import * as historySql from '@/modules/transformations/history/transformation-history.sql';
import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

interface Page {
  items: Array<Record<string, unknown> & { id: string }>;
  nextCursor: string | null;
}
interface Account {
  id: string;
  token: string;
}

/** `GET /api/transformations/history` against real Postgres (plan D1). */
describe('GET /api/transformations/history (e2e, step D1)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let admin: Account;
  let user: Account;
  let other: Account;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
  });
  afterAll(() => app.close());

  async function registerAndLogin(): Promise<Account> {
    const payload = {
      email: `history-${randomUUID()}@example.com`,
      password: 'correct horse 42',
    };
    const reg = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload,
    });
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload,
    });
    return {
      id: reg.json<{ id: string }>().id,
      token: login.cookies.find((c) => c.name === 'access_token')!.value,
    };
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
  afterEach(() => jest.restoreAllMocks());

  const get = (query = '', token: string | null = user.token) =>
    app.inject({
      method: 'GET',
      url: `/api/transformations/history?${query}`,
      cookies: token ? { access_token: token } : {},
    });

  const page = async (query = '', token = user.token): Promise<Page> => {
    const res = await get(query, token);
    expect(res.statusCode).toBe(200);
    return res.json<Page>();
  };

  const add = async (userId: string, createdAt: string, failed = false) => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO transformations (id, user_id, type, source_format, target_format, status,
         input_size, output_size, duration_ms, error_code, created_at, completed_at)
       VALUES ($1, $2, 'file', 'csv', 'json', $3, 10, $4, 5, $5, $6::timestamptz,
         $6::timestamptz + interval '5 ms')`,
      [
        id,
        userId,
        failed ? 'error' : 'success',
        failed ? null : 20,
        failed ? 'invalid_syntax' : null,
        createdAt,
      ],
    );
    return id;
  };

  /** Follows `nextCursor` to the end. */
  const walk = async (query: string, first?: string | null) => {
    const ids: string[] = [];
    let cursor = first;
    for (let guard = 0; guard < 20; guard++) {
      const body = await page(cursor ? `${query}&cursor=${cursor}` : query);
      ids.push(...body.items.map(({ id }) => id));
      cursor = body.nextCursor;
      if (!cursor) return ids;
    }
    throw new Error('walk did not end');
  };

  it('a real conversion is in the history at once', async () => {
    const form = new FormData();
    form.append('file', new Blob(['a\n1\n'], { type: 'text/csv' }), 'x.csv');
    form.append('targetFormat', 'json');
    const body = new Response(form);
    const converted = await app.inject({
      method: 'POST',
      url: '/api/convert',
      cookies: { access_token: user.token },
      payload: Buffer.from(await body.arrayBuffer()),
      headers: { 'content-type': body.headers.get('content-type')! },
    });
    expect(converted.statusCode).toBe(200);

    expect(await page()).toEqual({
      items: [
        {
          id: expect.any(String) as string,
          type: 'file',
          sourceFormat: 'csv',
          targetFormat: 'json',
          status: 'success',
          inputSize: 4,
          outputSize: converted.rawPayload.length,
          durationMs: expect.any(Number) as number,
          errorCode: null,
          storageStatus: 'not_requested',
          hasStoredFile: false,
          fileExpiresAt: null,
          createdAt: expect.stringMatching(/Z$/) as string,
        },
      ],
      nextCursor: null,
    });
  }, 30_000);

  it('no conversions → an empty page', async () => {
    expect(await page()).toEqual({ items: [], nextCursor: null });
  });

  it('a failed conversion shows its safe code and no output size', async () => {
    await add(user.id, '2026-01-01T00:00:00Z', true);

    expect((await page()).items).toEqual([
      expect.objectContaining({
        status: 'error',
        outputSize: null,
        errorCode: 'invalid_syntax',
      }),
    ]);
  });

  const LATER = '2099-01-01T00:00:00.000Z';
  const PAST = '2026-01-02T00:00:00.000Z';
  it.each([
    ['not_requested', null, null, null, false],
    ['pending', 'secret-key', null, null, false],
    ['available', 'secret-key', LATER, null, true],
    // Expired, but the daily cleanup has not run yet: the download already says 404.
    ['available', 'secret-key', PAST, null, false],
    ['error', 'secret-key', null, 'copy_lost', false],
  ])(
    'saved copy %s (key %s, until %s): neither the key nor the error code is shown',
    async (storageStatus, key, until, code, hasStoredFile) => {
      const id = await add(user.id, '2026-01-01T00:00:00Z');
      await db.query(
        `UPDATE transformations SET storage_status = $2, stored_file_key = $3,
           stored_file_until = $4, storage_error_code = $5 WHERE id = $1`,
        [id, storageStatus, key, until, code],
      );

      const res = await get();

      const [item] = res.json<Page>().items;
      expect(item).toMatchObject({
        storageStatus,
        hasStoredFile,
        fileExpiresAt: until,
      });
      // Exactly the fields of history doc 1.3.4.
      expect(Object.keys(item).sort()).toEqual(
        [
          'id',
          'type',
          'sourceFormat',
          'targetFormat',
          'status',
          'inputSize',
          'outputSize',
          'durationMs',
          'errorCode',
          'createdAt',
          'storageStatus',
          'hasStoredFile',
          'fileExpiresAt',
        ].sort(),
      );
      expect(res.body).not.toMatch(/secret-key|copy_lost/);
    },
  );

  describe('pages', () => {
    // Two pairs share a time; the last two times are one microsecond apart.
    const TIMES = [
      '2026-01-02T00:00:00.000000Z',
      '2026-01-02T00:00:00.000000Z',
      '2026-01-01T00:00:00.123457Z',
      '2026-01-01T00:00:00.123457Z',
      '2026-01-01T00:00:00.123456Z',
    ];
    let expected: string[];

    beforeEach(async () => {
      const rows: { id: string; at: string }[] = [];
      for (const at of TIMES) rows.push({ id: await add(user.id, at), at });
      await add(other.id, TIMES[0]);
      expected = rows
        .sort((a, b) => (a.at + a.id < b.at + b.id ? 1 : -1))
        .map(({ id }) => id);
    });

    it.each([1, 2, 5])(
      '%i per page: own rows, newest first, each exactly once',
      async (limit) => {
        expect(await walk(`limit=${limit}`)).toEqual(expected);
      },
    );

    it('a conversion added during the walk does not disturb it', async () => {
      const first = await page('limit=2');
      const late = await add(user.id, new Date().toISOString());

      expect(await walk('limit=2', first.nextCursor)).toEqual(
        expected.slice(2),
      );
      expect((await page('limit=1')).items[0].id).toBe(late);
    });

    it("someone else's cursor only moves the position: the rows are still the caller's own", async () => {
      const { nextCursor } = await page('limit=1');
      const mine = await add(other.id, '2025-01-01T00:00:00Z');

      const body = await page(`limit=1&cursor=${nextCursor}`, other.token);

      const own = await page('', other.token);
      expect(own.items.map(({ id }) => id)).toContain(mine);
      for (const { id } of body.items) expect(expected).not.toContain(id);
    });

    it('a changed limit or filter, or a damaged cursor → 400 invalid_cursor', async () => {
      const { nextCursor } = await page('limit=1');
      const filtered = await page('limit=1&type=file');

      const refused = [
        await get(`limit=2&cursor=${nextCursor}`),
        await get(`limit=1&status=success&cursor=${nextCursor}`),
        await get(`limit=1&cursor=${filtered.nextCursor}`),
        await get(`limit=1&cursor=${nextCursor!.slice(0, -2)}AA`),
        await get('limit=1&cursor='),
      ];
      for (const res of refused) {
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: 'invalid_cursor' });
      }
    });
  });

  describe('filters', () => {
    const FROM = '2026-01-01T00:00:00.000Z';
    const TO = '2026-01-02T00:00:00.000Z';
    /** name → id */
    let ids: Record<string, string>;

    beforeEach(async () => {
      ids = {
        before: await add(user.id, '2025-12-31T23:59:59.999Z'),
        from: await add(user.id, FROM),
        failed: await add(user.id, '2026-01-01T12:00:00Z', true),
        image: await add(user.id, '2026-01-01T13:00:00Z'),
        to: await add(user.id, TO),
      };
      await db.query(
        `UPDATE transformations SET type = 'image', source_format = 'png', target_format = 'jpeg' WHERE id = $1`,
        [ids.image],
      );
      await add(other.id, '2026-01-01T12:00:00Z', true); // must never appear
    });

    it.each([
      ['type=image', ['image']],
      ['type=file', ['to', 'failed', 'from', 'before']],
      ['sourceFormat=png', ['image']],
      ['targetFormat=jpeg', ['image']],
      ['status=error', ['failed']],
      ['type=file&status=success', ['to', 'from', 'before']],
      [`createdAtFrom=${FROM}`, ['to', 'image', 'failed', 'from']],
      [`createdAtTo=${TO}`, ['image', 'failed', 'from', 'before']],
      [`createdAtFrom=${FROM}&createdAtTo=${TO}`, ['image', 'failed', 'from']],
      ['type=image&sourceFormat=csv', []], // valid values that never meet
    ])('%s → %j, also page by page', async (query, names) => {
      const wanted = names.map((name) => ids[name]);

      expect((await page(query)).items.map(({ id }) => id)).toEqual(wanted);
      expect(await walk(`${query}&limit=1`)).toEqual(wanted);
    });
  });

  describe('access', () => {
    const denied = { code: 'permission_denied' };

    it('no session → 401', async () => {
      expect((await get('', null)).statusCode).toBe(401);
    });

    it('without transformations@history → 403, before the parameters are checked', async () => {
      await db.query('DELETE FROM user_roles WHERE user_id = $1', [user.id]);
      await db.query('UPDATE rbac_policy_state SET version = version + 1');

      const res = await get('limit=0');

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject(denied);
    });
  });

  it.each([
    'limit=0',
    'limit=101',
    'limit=1&limit=2',
    'sort=id',
    // Refused, not ignored: a client must not take its own rows for another user's.
    'userId=11111111-1111-4111-8111-111111111111',
    'type=text',
    'targetFormat=svg',
    'createdAtFrom=2026-01-01',
    'createdAtFrom=2026-01-02T00:00:00Z&createdAtTo=2026-01-01T00:00:00Z',
  ])('%s → 400 bad_request', async (query) => {
    const res = await get(query);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'bad_request' });
  });

  it('logs one line: the names of the filters, not their values', async () => {
    await add(user.id, '2026-01-01T00:00:00Z');
    const lines: string[] = [];
    jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((m: unknown) => void lines.push(String(m)));

    await page('type=file&status=success');

    expect(
      lines.filter((l) => l.startsWith('transformations.history ')),
    ).toEqual([
      expect.stringMatching(
        `actorUserId=${user.id} scope=own filters=type,status limit=20 count=1 result=success durationMs=\\d+$`,
      ),
    ]);
  });

  it('a query over 2 s → 503', async () => {
    jest
      .spyOn(historySql, 'buildHistoryQuery')
      .mockReturnValue({ sql: 'SELECT pg_sleep(5)', params: [] });

    const res = await get();

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'service_unavailable' });
  }, 10_000);

  it('the index gives the order, also with every filter: no sort step', async () => {
    const { sql, params } = historySql.buildHistoryQuery(
      user.id,
      {
        limit: 20,
        type: TransformationType.File,
        sourceFormat: 'csv',
        targetFormat: 'json',
        status: TransformationStatus.Success,
        createdAtFrom: '2025-01-01T00:00:00.000Z',
        createdAtTo: '2027-01-01T00:00:00.000Z',
      },
      { createdAt: '2026-01-01T00:00:00.000000Z', id: randomUUID() },
    );
    const plan = await db.transaction(async (manager) => {
      // The test table is tiny, so Postgres would read it whole; ask what it does when it cannot.
      await manager.query('SET LOCAL enable_seqscan = off');
      await manager.query('SET LOCAL enable_bitmapscan = off');
      return JSON.stringify(await manager.query(`EXPLAIN ${sql}`, params));
    });

    expect(plan).toContain(
      'Index Scan Backward using \\"IDX_transformations_user_created\\"',
    );
    expect(plan).not.toContain('Sort');
  });
});
