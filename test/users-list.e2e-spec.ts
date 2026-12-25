import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

import * as listSql from '@/modules/users/listing/user-list.sql';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { grantPermission, seedRbac } from './e2e/rbac';

interface Page {
  items: Array<Record<string, unknown> & { id: string; email: string }>;
  nextCursor: string | null;
}

/**
 * `GET /admin/users` over HTTP against real Postgres (listing doc 1.3, listing plan C5).
 * Each test: an `admin` (users: all actions, incl. list) and a plain `user` (no list).
 * Extra rows are inserted straight in SQL with FIXED timestamps, so ties are exact.
 */
describe('GET /admin/users (e2e, listing C5–C6)', () => {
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
  });

  const PASSWORD = 'correct horse 42';

  async function registerAndLogin(): Promise<{ id: string; token: string }> {
    const email = `list-${randomUUID()}@example.com`;
    const reg = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email, password: PASSWORD },
    });
    expect(reg.statusCode).toBe(201);
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: PASSWORD },
    });
    expect(login.statusCode).toBe(204);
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
    plain = await registerAndLogin();
    await seedRbac(app, admin.id);
  });
  afterEach(() => jest.restoreAllMocks());

  /** Raw query string, so a test can repeat a parameter exactly as a browser would. */
  const list = (query = '', token: string | null = admin.token) =>
    app.inject({
      method: 'GET',
      url: `/admin/users${query ? `?${query}` : ''}`,
      cookies: token ? { access_token: token } : {},
    });

  const page = async (query: string): Promise<Page> => {
    const res = await list(query);
    expect(res.statusCode).toBe(200);
    return res.json<Page>();
  };

  /** Follows `nextCursor` until null; returns every id in the order received. */
  const walk = async (query: string): Promise<string[]> => {
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 50; guard++) {
      const suffix: string = cursor
        ? `&cursor=${encodeURIComponent(cursor)}`
        : '';
      const body = await page(`${query}${suffix}`);
      ids.push(...body.items.map((item) => item.id));
      cursor = body.nextCursor;
      if (!cursor) return ids;
    }
    throw new Error('walk did not end');
  };

  interface Row {
    email: string;
    createdAt?: string;
    status?: string;
    displayName?: string | null;
    photoKey?: string | null;
  }

  /** Inserts a user directly. A `deleted` row has no hash, name or photo (CHK_users_password_hash). */
  const insertUser = async (row: Row): Promise<string> => {
    const id = randomUUID();
    const status = row.status ?? 'active';
    await db.query(
      `INSERT INTO users (id, email, password_hash, status, display_name, photo_key, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()), COALESCE($7::timestamptz, now()))`,
      [
        id,
        row.email,
        status === 'deleted' ? null : 'not-a-real-hash',
        status,
        row.displayName ?? null,
        row.photoKey ?? null,
        row.createdAt ?? null,
      ],
    );
    return id;
  };

  describe('access order (doc step 2: 403 before search validation)', () => {
    it('no session → 401', async () => {
      const res = await list('', null);

      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: 'invalid_session' });
    });

    it('without users@list → 403 permission_denied, even with an invalid query', async () => {
      const res = await list('limit=0&bogus=1&searchBy=email', plain.token);

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'permission_denied' });
    });
  });

  describe('first page', () => {
    it('200 with exactly the 7 SafeProfile fields and no next page', async () => {
      const body = await page('');

      expect(body.nextCursor).toBeNull();
      expect(body.items.map((i) => i.id).sort()).toEqual(
        [admin.id, plain.id].sort(),
      );
      for (const item of body.items) {
        expect(Object.keys(item).sort()).toEqual([
          'createdAt',
          'displayName',
          'email',
          'id',
          'photoUrl',
          'status',
          'updatedAt',
        ]);
      }
    });

    it('empty page → items [] and nextCursor null', async () => {
      expect(await page('searchBy=email&q=nobody-here')).toEqual({
        items: [],
        nextCursor: null,
      });
    });

    it('an exact last page (count = limit) → nextCursor null', async () => {
      expect((await page('limit=2')).nextCursor).toBeNull();
    });
  });

  describe('keyset walk with equal createdAt (fixed timestamps)', () => {
    // Two groups tie exactly; T1 and T2 differ by ONE microsecond, which a millisecond cursor would lose.
    const T1 = '2020-01-01T00:00:00.123456Z';
    const T2 = '2020-01-01T00:00:00.123457Z';
    const T3 = '2020-01-02T00:00:00.000000Z';
    let rows: Array<{ id: string; createdAt: string }>;

    beforeEach(async () => {
      rows = [];
      for (const [n, createdAt] of [T1, T1, T1, T2, T2, T2, T3].entries()) {
        const id = await insertUser({
          email: `tie-${n}@example.com`,
          createdAt,
        });
        rows.push({ id, createdAt });
      }
    });

    /** The expected order, computed independently in JS (lowercase uuids sort like Postgres uuids). */
    const expected = (sort: 'createdAt' | 'id', order: 'asc' | 'desc') => {
      const key = (r: { id: string; createdAt: string }) =>
        sort === 'createdAt' ? [r.createdAt, r.id] : [r.id, r.createdAt];
      const sorted = [...rows].sort((a, b) => {
        const [a1, a2] = key(a);
        const [b1, b2] = key(b);
        return a1 === b1 ? a2.localeCompare(b2) : a1 < b1 ? -1 : 1;
      });
      return (order === 'asc' ? sorted : sorted.reverse()).map((r) => r.id);
    };

    it.each([
      ['createdAt', 'asc'],
      ['createdAt', 'desc'],
      ['id', 'asc'],
      ['id', 'desc'],
    ] as const)(
      'sort=%s order=%s, 2 per page: every row once, in order',
      async (sort, order) => {
        const ids = await walk(
          `searchBy=email&q=tie-&sort=${sort}&order=${order}&limit=2`,
        );

        expect(new Set(ids).size).toBe(ids.length);
        expect(ids).toEqual(expected(sort, order));
      },
    );

    it('the same walk without a search uses the default index path', async () => {
      const ids = await walk('limit=3&order=asc');

      // The fixtures are older than the two registered users, so they come first.
      expect(ids.slice(0, rows.length)).toEqual(expected('createdAt', 'asc'));
      expect(ids).toHaveLength(rows.length + 2);
    });
  });

  describe('search', () => {
    it('email: % and _ are literal, not wildcards', async () => {
      const percent = await insertUser({ email: 'pct%x@example.com' });
      await insertUser({ email: 'pctax@example.com' });
      const underscore = await insertUser({ email: 'und_x@example.com' });
      await insertUser({ email: 'undax@example.com' });
      const backslash = await insertUser({ email: 'bs\\x@example.com' });
      await insertUser({ email: 'bsax@example.com' });

      const ids = async (q: string) =>
        (await page(`searchBy=email&q=${encodeURIComponent(q)}`)).items.map(
          (i) => i.id,
        );

      expect(await ids('pct%')).toEqual([percent]);
      expect(await ids('und_')).toEqual([underscore]);
      expect(await ids('bs\\')).toEqual([backslash]);
    });

    it('email: trimmed and lowercased before matching', async () => {
      const id = await insertUser({ email: 'casey@example.com' });

      const body = await page(
        `searchBy=email&q=${encodeURIComponent(' CAS ')}`,
      );

      expect(body.items.map((i) => i.id)).toEqual([id]);
    });

    it('displayName: literal, case-insensitive prefix after NFC', async () => {
      const id = await insertUser({
        email: 'name@example.com',
        displayName: 'Ádám Smith',
      });
      await insertUser({
        email: 'other@example.com',
        displayName: 'Adam Smith',
      });

      // 'Á' sent decomposed (A + U+0301) and in upper case still finds the NFC 'Ádám'.
      const q = encodeURIComponent('A\u0301DÁ');
      const body = await page(`searchBy=displayName&q=${q}`);

      expect(body.items.map((i) => i.id)).toEqual([id]);
    });

    it('id: exact match; uppercase or non-uuid values find nothing (and never 500)', async () => {
      expect(
        (await page(`searchBy=id&q=${plain.id}`)).items.map((i) => i.id),
      ).toEqual([plain.id]);
      expect(
        (await page(`searchBy=id&q=${plain.id.toUpperCase()}`)).items,
      ).toEqual([]);
      expect((await page('searchBy=id&q=abc')).items).toEqual([]);
    });
  });

  describe('statuses', () => {
    it('all 5 statuses are listed; photoUrl only for live accounts', async () => {
      const blocked = await insertUser({
        email: 'blocked@example.com',
        status: 'blocked',
        photoKey: 'photos/blocked.webp',
      });
      const deleting = await insertUser({
        email: 'deleting@example.com',
        status: 'deleting',
        photoKey: 'photos/deleting.webp',
      });
      await insertUser({ email: 'pending@example.com', status: 'pending' });
      await insertUser({
        email: `deleted.${randomUUID().replace(/-/g, '')}@example.invalid`,
        status: 'deleted',
      });

      const body = await page('');
      const byId = new Map(body.items.map((i) => [i.id, i]));

      expect(new Set(body.items.map((i) => i.status))).toEqual(
        new Set(['pending', 'active', 'blocked', 'deleting', 'deleted']),
      );
      expect(byId.get(blocked)?.photoUrl).toBe(
        `https://api.e2e.test/users/${blocked}/photo`,
      );
      expect(byId.get(deleting)?.photoUrl).toBeNull();
    });

    it('status filter returns only that status', async () => {
      const blocked = await insertUser({
        email: 'b1@example.com',
        status: 'blocked',
      });

      const body = await page('status=blocked');

      expect(body.items.map((i) => i.id)).toEqual([blocked]);
    });
  });

  describe('snapshot', () => {
    it('rows created after the first page never appear in that walk', async () => {
      const first = await page('order=asc&limit=1');
      expect(first.nextCursor).not.toBeNull();

      const late = await insertUser({ email: 'late@example.com' });

      const rest = await walk(
        `order=asc&limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`,
      );
      expect([first.items[0].id, ...rest]).not.toContain(late);
      expect([first.items[0].id, ...rest].sort()).toEqual(
        [admin.id, plain.id].sort(),
      );

      // A NEW walk (fresh snapshot) does see it.
      expect(await walk('order=asc&limit=1')).toContain(late);
    });
  });

  describe('invalid requests', () => {
    it('a changed parameter with the old cursor → 400 invalid_cursor', async () => {
      const { nextCursor } = await page('limit=1');
      const cursor = encodeURIComponent(nextCursor!);

      for (const changed of [
        'limit=2',
        'limit=1&order=asc',
        'limit=1&status=active',
      ]) {
        const res = await list(`${changed}&cursor=${cursor}`);
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual(
          expect.objectContaining({ code: 'invalid_cursor' }),
        );
        expect(res.json()).not.toHaveProperty('details');
      }
    });

    it('a tampered cursor → 400 invalid_cursor', async () => {
      const { nextCursor } = await page('limit=1');
      const tampered = `${nextCursor!.slice(0, -2)}AA`;

      const res = await list(`limit=1&cursor=${encodeURIComponent(tampered)}`);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'invalid_cursor' });
    });

    it.each([
      ['a repeated parameter', 'limit=1&limit=2'],
      ['an unknown parameter', 'search=adm'],
      ['limit out of range', 'limit=101'],
      ['q without searchBy', 'q=adm'],
      ['a 2-character email prefix', 'searchBy=email&q=ad'],
    ])('%s → 400 bad_request', async (_label, query) => {
      const res = await list(query);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad_request' });
    });
  });

  describe('per-actor rate limit (doc 1.6: 60 per actor per minute)', () => {
    it('LIMIT requests are answered, the next → 429 with Retry-After; other actors are unaffected', async () => {
      overrideConfig(app, { USER_LIST_RATE_LIMIT_USER: '2' });

      expect((await list('')).statusCode).toBe(200);
      // A 400 still spends the budget: malformed requests are not a way around it.
      expect((await list('limit=0')).statusCode).toBe(400);
      const blocked = await list('');
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json()).toMatchObject({ code: 'rate_limit_exceeded' });
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

      // A second admin has its own budget.
      const other = await registerAndLogin();
      await grantPermission(app, other.id, 'users', 'list');
      expect((await list('', other.token)).statusCode).toBe(200);
    });

    it('a caller without users@list gets 403 and spends no budget', async () => {
      overrideConfig(app, { USER_LIST_RATE_LIMIT_USER: '1' });

      for (let n = 0; n < 3; n++) {
        expect((await list('', plain.token)).statusCode).toBe(403);
      }
    });
  });

  describe('audit (doc 1.5)', () => {
    it('one users.list line with names and whitelisted values; never q, the cursor or items', async () => {
      const { nextCursor } = await page('limit=1');
      const lines: string[] = [];
      jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation((m: unknown) => void lines.push(String(m)));

      await page(`limit=1&searchBy=email&q=list-&sort=createdAt&order=desc`);
      const listLines = lines.filter((l) => l.startsWith('users.list '));

      expect(listLines).toHaveLength(1);
      expect(listLines[0]).toMatch(
        new RegExp(
          `^users\\.list actorUserId=${admin.id} searchBy=email status=none ` +
            'sort=createdAt order=desc limit=1 count=1 hasNext=true durationMs=\\d+',
        ),
      );
      const all = lines.join('\n');
      expect(all).not.toContain('q=list-');
      expect(all).not.toContain('@example.com');
      expect(all).not.toContain(nextCursor!);
    });
  });

  describe('2 s statement timeout (doc 1.3.1)', () => {
    it('a query that runs too long → 503 service_unavailable; the next request is fine', async () => {
      // A real Postgres query that outlives statement_timeout: proves SET LOCAL is applied on
      // the SAME connection and transaction as the page query, and that 57014 becomes a 503.
      const spy = jest
        .spyOn(listSql, 'buildUserListQuery')
        .mockReturnValue({ sql: 'SELECT pg_sleep(5)', params: [] });

      const startedAt = Date.now();
      const res = await list('');
      const tookMs = Date.now() - startedAt;

      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'service_unavailable' });
      expect(tookMs).toBeGreaterThanOrEqual(1900);
      expect(tookMs).toBeLessThan(4500);

      // LOCAL: the pooled connection must not keep the 2 s limit (or a broken transaction).
      spy.mockRestore();
      expect((await list('')).statusCode).toBe(200);
      const [{ statement_timeout }] = await db.query<
        { statement_timeout: string }[]
      >('SHOW statement_timeout');
      expect(statement_timeout).toBe('0');
    }, 15_000);
  });
});
