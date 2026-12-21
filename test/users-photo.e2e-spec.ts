import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

/** Set by test/e2e/test-env.ts before the app boots: the directory the LocalStorageAdapter reads. */
const STORAGE_ROOT = process.env.STORAGE_LOCAL_ROOT!;

/** Not a real image: the endpoint streams bytes as stored, it never decodes them. */
const PHOTO_BYTES = Buffer.from('RIFF\x0c\x00\x00\x00WEBPVP8 e2e-photo');

/**
 * `GET /users/{userId}/photo` over HTTP against real Postgres and a real (temp) directory
 * (viewing doc 1.3.2, viewing plan Step 6). Same two users as users-profile.e2e-spec.ts:
 * `admin` (users@read_any) and `plain` (users@read only).
 */
describe('GET /users/{userId}/photo (e2e, viewing Step 6)', () => {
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

  async function registerAndLogin(): Promise<{ id: string; token: string }> {
    const email = `photo-${randomUUID()}@example.com`;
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

  const keyFor = (userId: string) => `users/${userId}/secret-key.webp`;

  /** Points the row at a key. The object is written separately, so tests can leave it out. */
  const setPhotoKey = (userId: string, key: string | null) =>
    db.query('UPDATE users SET photo_key = $1 WHERE id = $2', [key, userId]);

  const writePhoto = async (key: string) => {
    const path = join(STORAGE_ROOT, key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, PHOTO_BYTES);
  };

  /** Row + object: a consistent photo. */
  const givePhoto = async (userId: string) => {
    await setPhotoKey(userId, keyFor(userId));
    await writePhoto(keyFor(userId));
  };

  const get = (token: string | null, userId: string) =>
    app.inject({
      method: 'GET',
      url: `/users/${userId}/photo`,
      cookies: token ? { access_token: token } : {},
    });

  describe('200: the stored bytes, with safe headers', () => {
    it('own photo → exact bytes, image/webp, length, nosniff, private cache', async () => {
      await givePhoto(plain.id);

      const res = await get(plain.token, plain.id);

      expect(res.statusCode).toBe(200);
      expect(res.rawPayload.equals(PHOTO_BYTES)).toBe(true);
      expect(res.headers['content-type']).toBe('image/webp');
      expect(res.headers['content-length']).toBe(String(PHOTO_BYTES.length));
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('private, max-age=300');
      expect(JSON.stringify(res.headers)).not.toContain('secret-key');
    });

    it("admin (users@read_any) → someone else's photo", async () => {
      await givePhoto(plain.id);

      const res = await get(admin.token, plain.id);

      expect(res.statusCode).toBe(200);
      expect(res.rawPayload.equals(PHOTO_BYTES)).toBe(true);
    });

    it('the profile photoUrl and the photo endpoint agree', async () => {
      await givePhoto(plain.id);

      const profile = await app.inject({
        method: 'GET',
        url: `/users/${plain.id}`,
        cookies: { access_token: plain.token },
      });
      const { pathname } = new URL(
        profile.json<{ photoUrl: string }>().photoUrl,
      );
      const res = await app.inject({
        method: 'GET',
        url: pathname,
        cookies: { access_token: plain.token },
      });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('denied before any lookup (same as the profile)', () => {
    it('no cookie → 401 invalid_session', async () => {
      const res = await get(null, plain.id);

      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: 'invalid_session' });
    });

    it.each([
      ['an existing user with a photo', 'existing'],
      ['a made-up id', 'ghost'],
    ] as const)(
      'plain user, %s → 403 permission_denied (same answer)',
      async (_label, target) => {
        await givePhoto(admin.id);
        const id = target === 'existing' ? admin.id : randomUUID();

        const res = await get(plain.token, id);

        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ code: 'permission_denied' });
      },
    );

    it('bad format → 400 bad_request', async () => {
      const res = await get(admin.token, 'bad.id');

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad_request' });
    });
  });

  describe('404: nothing to show (storage is not consulted)', () => {
    it('no photo key → 404', async () => {
      const res = await get(plain.token, plain.id);

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ code: 'not_found' });
    });

    it.each(['deleting', 'deleted'])(
      'status %s, key AND object present → 404, never the bytes',
      async (status) => {
        await givePhoto(plain.id);
        await db.query('UPDATE users SET status = $1 WHERE id = $2', [
          status,
          plain.id,
        ]);

        const res = await get(admin.token, plain.id);

        expect(res.statusCode).toBe(404);
        expect(res.json()).toMatchObject({ code: 'not_found' });
      },
    );

    it.each(['pending', 'blocked'])(
      'status %s is still viewable: key AND object present → 200 with the bytes',
      async (status) => {
        await givePhoto(plain.id);
        await db.query('UPDATE users SET status = $1 WHERE id = $2', [
          status,
          plain.id,
        ]);

        const res = await get(admin.token, plain.id);

        expect(res.statusCode).toBe(200);
        expect(res.rawPayload.equals(PHOTO_BYTES)).toBe(true);
      },
    );

    it('admin, made-up uuid → 404', async () => {
      const res = await get(admin.token, randomUUID());

      expect(res.statusCode).toBe(404);
    });

    it('admin, valid-format non-uuid → 404 (no 500 from Postgres)', async () => {
      const res = await get(admin.token, 'not_a-uuid');

      expect(res.statusCode).toBe(404);
    });
  });

  describe('503: the row says there is a photo, storage cannot give it', () => {
    it('key without object → 503 service_unavailable, JSON, not cacheable, no key', async () => {
      await setPhotoKey(plain.id, keyFor(plain.id));

      const res = await get(plain.token, plain.id);

      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'service_unavailable' });
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.headers['cache-control']).toBeUndefined();
      expect(res.body).not.toContain('secret-key');
    });

    it('a traversal key in the row → 503, nothing outside the root is read', async () => {
      await setPhotoKey(plain.id, '../../../../etc/passwd');

      const res = await get(plain.token, plain.id);

      expect(res.statusCode).toBe(503);
      expect(res.body).not.toContain('root:');
    });

    // chmod 000 has no effect for root (some CI containers): skip rather than lie.
    const itUnlessRoot = process.getuid?.() === 0 ? it.skip : it;
    itUnlessRoot('storage cannot read the file (EACCES) → 503', async () => {
      await givePhoto(plain.id);
      const path = join(STORAGE_ROOT, keyFor(plain.id));
      await chmod(path, 0o000);

      try {
        const res = await get(plain.token, plain.id);

        expect(res.statusCode).toBe(503);
        expect(res.json()).toMatchObject({ code: 'service_unavailable' });
      } finally {
        await chmod(path, 0o600);
      }
    });
  });
});
