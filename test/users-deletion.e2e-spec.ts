import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { Logger } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTransport, SendMailOptions } from 'nodemailer';
import { DataSource } from 'typeorm';

import { StorageAdapter } from '@/core/storage/storage.adapter';
import {
  MAIL_TRANSPORT,
  type MailTransport,
} from '@/modules/mail/mail-transport.provider';
import {
  LoginFailures,
  MAX_LOGIN_FAILURES,
} from '@/modules/auth/login-failures.service';
import { TransformationType } from '@/modules/transformations/history/transformation.entity';
import { TransformationRecorder } from '@/modules/transformations/history/transformation-recorder';
import { TransformationsEraser } from '@/modules/transformations/history/transformations.eraser';
import { DeletionWorker } from '@/modules/users/deletion/deletion.worker';
import { EraserRegistry } from '@/modules/users/deletion/eraser-registry';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import {
  countEmailsTo,
  deletionOtpFrom,
  deletionTokenFrom,
  latestEmailTo,
} from './e2e/mailpit';
import { grantPermission, seedRbac } from './e2e/rbac';

const anyString = expect.any(String) as unknown;

interface Actor {
  id: string;
  token: string;
  email: string;
}

/**
 * User deletion over HTTP (deletion doc 1.3, plan Steps B3–B9): real Postgres, real SMTP to Mailpit.
 * Codes and links are read from the delivered messages, never from the API.
 * `admin` holds every `users` action (bootstrap `admin` role) and `rbac@manage`; `plain` holds the
 * default `user` role: users@read, update, delete.
 */
describe('User deletion (e2e, plan Steps B3–B9)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let admin: Actor;
  let plain: Actor;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
  });
  afterAll(async () => {
    await app.close();
  });

  const PASSWORD = 'correct horse 42';

  async function registerAndLogin(): Promise<Actor> {
    const email = `del-${randomUUID()}@example.com`;
    const reg = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email, password: PASSWORD },
    });
    expect(reg.statusCode).toBe(201);
    return {
      id: reg.json<{ id: string }>().id,
      token: await login(email),
      email,
    };
  }

  async function login(email: string, password = PASSWORD): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password },
    });
    expect(res.statusCode).toBe(204);
    return res.cookies.find((c) => c.name === 'access_token')!.value;
  }

  beforeEach(async () => {
    await resetDatabase(app);
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
      DELETION_CONFIRMATION_METHOD: 'otp',
    });
    admin = await registerAndLogin();
    plain = await registerAndLogin();
    await seedRbac(app, admin.id);
  });
  afterEach(() => jest.restoreAllMocks());

  const newKey = () => randomBytes(16).toString('hex');

  const post = (
    token: string,
    url: string,
    payload?: object,
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method: 'POST',
      url,
      cookies: { access_token: token },
      headers,
      ...(payload ? { payload } : {}),
    });

  const startChallenge = (who: Actor) =>
    post(who.token, `/users/${who.id}/deletion-challenge`);
  const resendChallenge = (who: Actor, challengeId: string) =>
    post(who.token, `/users/${who.id}/deletion-challenge/resend`, {
      challengeId,
    });

  /** Moves `last_sent_at` back, as if `seconds` had passed. */
  const age = (challengeId: string, seconds: number) =>
    db.query(
      `UPDATE deletion_challenges SET last_sent_at = last_sent_at - make_interval(secs => $2) WHERE id = $1`,
      [challengeId, seconds],
    );

  const challengeRow = async (id: string) =>
    (
      await db.query<
        {
          attempts: number;
          consumed_reason: string | null;
          secret_hash: string;
        }[]
      >(
        'SELECT attempts, consumed_reason, secret_hash FROM deletion_challenges WHERE id = $1',
        [id],
      )
    )[0];

  /** Starts a challenge for `who` and returns its id + the code from Mailpit. */
  const startOtp = async (who: Actor = plain, atLeast = 1) => {
    const res = await startChallenge(who);
    expect(res.statusCode).toBe(202);
    const { challengeId } = res.json<{ challengeId: string }>();
    const code = deletionOtpFrom(await latestEmailTo(who.email, atLeast));
    return { challengeId, code };
  };

  // ───────────────────────────── Step B3: initiate + resend ─────────────────────────────

  describe('POST /users/{id}/deletion-challenge', () => {
    it('202 with the safe fields only; the code goes to the CURRENT address', async () => {
      const res = await startChallenge(plain);

      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({
        confirmationRequired: true,
        method: 'otp',
        challengeId: anyString,
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      });
      expect(res.body).not.toContain(plain.email);
      expect(deletionOtpFrom(await latestEmailTo(plain.email))).toMatch(
        /^\d{6}$/,
      );
      // Only the HMAC is stored, never the code.
      const row = await challengeRow(
        res.json<{ challengeId: string }>().challengeId,
      );
      expect(row.secret_hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('magic_link: the link carries challengeId.secret in the fragment', async () => {
      overrideConfig(app, { DELETION_CONFIRMATION_METHOD: 'magic_link' });

      const res = await startChallenge(plain);

      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ method: 'magic_link' });
      const token = deletionTokenFrom(await latestEmailTo(plain.email));
      expect(token.split('.')[0]).toBe(
        res.json<{ challengeId: string }>().challengeId,
      );
    });

    it("someone else's id → 403, even for an admin, and no message is sent", async () => {
      const res = await post(
        admin.token,
        `/users/${plain.id}/deletion-challenge`,
      );

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'permission_denied' });
      expect(await countEmailsTo(plain.email)).toBe(0);
    });

    it('without users@delete → 403 permission_denied', async () => {
      await db.query(
        `DELETE FROM grant_actions ga USING permission_actions pa
         WHERE ga.permission_action_id = pa.id AND pa.name = 'delete'`,
      );
      await db.query('UPDATE rbac_policy_state SET version = version + 1');
      const warnings: string[] = [];
      jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation((m: unknown) => void warnings.push(String(m)));

      const res = await startChallenge(plain);

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'permission_denied' });
      // Deletion doc 1.5: the rbac.denied line names the route, never the caller.
      const denied = warnings.filter((w) => w.startsWith('rbac.denied'));
      expect(denied).toEqual([
        expect.stringMatching(
          /^rbac\.denied op=DeletionController\.startChallenge /,
        ),
      ]);
      expect(denied[0]).not.toContain(plain.id);
    });

    it('a second initiate within 60 s → 429 with Retry-After; after the pause the old one is replaced', async () => {
      const first = await startOtp();

      const tooSoon = await startChallenge(plain);
      expect(tooSoon.statusCode).toBe(429);
      expect(Number(tooSoon.headers['retry-after'])).toBeGreaterThan(0);

      await age(first.challengeId, 61);
      const second = await startChallenge(plain);
      expect(second.statusCode).toBe(202);
      expect((await challengeRow(first.challengeId)).consumed_reason).toBe(
        'replaced',
      );
    });

    it('a deletion job already exists → 409, and no message is sent', async () => {
      // A job for an ACTIVE user is not a reachable state over HTTP (acceptance sets `deleting` in the
      // same transaction); inserted directly to prove the service checks the job, not just the status.
      await db.query(
        `INSERT INTO deletion_jobs (id, user_id, tombstone_email, next_attempt_at)
         VALUES ($1, $2, $3, now())`,
        [newKey(), plain.id, `deleted.${newKey()}@example.invalid`],
      );

      const res = await startChallenge(plain);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'conflict' });
      expect(await countEmailsTo(plain.email)).toBe(0);
    });

    it('SMTP down → 503 with challengeId + retryAfterSeconds (no secret, no email); the challenge is kept', async () => {
      const transport = app.get<MailTransport>(MAIL_TRANSPORT);
      const deadSmtp = createTransport({ host: '127.0.0.1', port: 1 });
      jest
        .spyOn(transport, 'sendMail')
        .mockImplementation(((mail: SendMailOptions) =>
          deadSmtp.sendMail(mail)) as never);

      const failed = await startChallenge(plain);

      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toEqual({
        statusCode: 503,
        code: 'service_unavailable',
        message: 'Email service is unavailable',
        confirmationRequired: true,
        method: 'otp',
        challengeId: anyString,
        retryAfterSeconds: 60,
      });
      expect(failed.body).not.toContain(plain.email);
      const { challengeId } = failed.json<{ challengeId: string }>();
      expect((await challengeRow(challengeId)).consumed_reason).toBeNull();
    });
  });

  describe('POST /users/{id}/deletion-challenge/resend', () => {
    it('after 60 s: 202, same challenge, new secret, attempts reset', async () => {
      const { challengeId } = await startOtp();
      await db.query(
        'UPDATE deletion_challenges SET attempts = 3 WHERE id = $1',
        [challengeId],
      );
      const before = await challengeRow(challengeId);
      await age(challengeId, 61);

      const res = await resendChallenge(plain, challengeId);

      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ challengeId });
      const after = await challengeRow(challengeId);
      expect(after.attempts).toBe(0);
      expect(after.secret_hash).not.toBe(before.secret_hash);
      expect(await countEmailsTo(plain.email)).toBe(2);
    });

    it('within 60 s → 429', async () => {
      const { challengeId } = await startOtp();
      expect((await resendChallenge(plain, challengeId)).statusCode).toBe(429);
    });

    it.each([
      ['replaced', 400],
      ['confirmed', 400],
      ['user_inactive', 400],
      ['attempts_exhausted', 429],
      ['job_exists', 409],
    ])('a challenge consumed as %s → %i', async (reason, status) => {
      const { challengeId } = await startOtp();
      await db.query(
        `UPDATE deletion_challenges SET consumed_at = now(), consumed_reason = $2 WHERE id = $1`,
        [challengeId, reason],
      );
      await age(challengeId, 61);

      expect((await resendChallenge(plain, challengeId)).statusCode).toBe(
        status,
      );
    });

    it("an unknown id, or another user's challenge → the same 400", async () => {
      const theirs = await startOtp(admin);

      expect((await resendChallenge(plain, randomUUID())).statusCode).toBe(400);
      expect(
        (await resendChallenge(plain, theirs.challengeId)).statusCode,
      ).toBe(400);
    });
  });

  // ───────────────────────────── shared helpers for acceptance + status ─────────────────────────────

  const confirm = (
    who: Actor,
    key: string | null,
    payload: object,
    options: { userId?: string; cookie?: boolean } = {},
  ) =>
    app.inject({
      method: 'POST',
      url: `/users/${options.userId ?? who.id}/deletion-confirm`,
      cookies: options.cookie === false ? {} : { access_token: who.token },
      headers: key === null ? {} : { 'idempotency-key': key },
      payload,
    });

  const adminDelete = (who: Actor, targetId: string, key: string | null) =>
    app.inject({
      method: 'DELETE',
      url: `/users/${targetId}`,
      cookies: { access_token: who.token },
      headers: key === null ? {} : { 'idempotency-key': key },
    });

  const statusByReceipt = (userId: string, receipt: string) =>
    app.inject({
      method: 'GET',
      url: `/users/${userId}/deletion-status`,
      headers: { 'deletion-receipt': receipt },
    });

  const statusAsAdmin = (who: Actor, userId: string) =>
    app.inject({
      method: 'GET',
      url: `/users/${userId}/deletion-status`,
      cookies: { access_token: who.token },
    });

  const userRow = async (id: string) =>
    (
      await db.query<
        {
          email: string;
          status: string;
          password_hash: string | null;
          display_name: string | null;
          photo_key: string | null;
        }[]
      >(
        'SELECT email, status, password_hash, display_name, photo_key FROM users WHERE id = $1',
        [id],
      )
    )[0];

  const jobRow = async (id: string) =>
    (
      await db.query<
        {
          user_id: string;
          status: string;
          attempts: number;
          tombstone_email: string;
          last_error_code: string | null;
          lease_until: Date | null;
        }[]
      >('SELECT * FROM deletion_jobs WHERE id = $1', [id])
    )[0];

  const roleCount = async (userId: string) =>
    Number(
      (
        await db.query<{ n: string }[]>(
          'SELECT count(*) AS n FROM user_roles WHERE user_id = $1',
          [userId],
        )
      )[0].n,
    );

  const policyVersion = async () =>
    Number(
      (
        await db.query<{ version: string }[]>(
          'SELECT version FROM rbac_policy_state WHERE id = 1',
        )
      )[0].version,
    );

  const me = (who: Actor) =>
    app.inject({
      method: 'GET',
      url: `/users/${who.id}`,
      cookies: { access_token: who.token },
    });

  /** A wrong 6-digit code, guaranteed different from the real one. */
  const wrongCode = (code: string) => (code === '000000' ? '111111' : '000000');

  // ───────────────────────────── Step B5: Self confirm ─────────────────────────────

  describe('POST /users/{id}/deletion-confirm', () => {
    it('OTP: 202 receipt; deleting, roles dropped, version bumped, challenges consumed, cookies expired', async () => {
      const { challengeId, code } = await startOtp();
      const emailChange = await post(
        plain.token,
        `/users/${plain.id}/email-change`,
        {
          newEmail: `other-${randomUUID()}@example.com`,
        },
      );
      expect(emailChange.statusCode).toBe(202);
      const versionBefore = await policyVersion();
      const key = newKey();

      const res = await confirm(plain, key, { challengeId, code });

      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({
        jobId: key,
        status: 'queued',
        statusUrl: `/users/${plain.id}/deletion-status`,
      });
      // Both cookies expired, with their original paths (otherwise the browser keeps the real ones).
      const cleared = Object.fromEntries(res.cookies.map((c) => [c.name, c]));
      expect(cleared.access_token).toMatchObject({ value: '', path: '/' });
      expect(cleared.refresh_token).toMatchObject({
        value: '',
        path: '/auth/refresh',
      });

      expect((await userRow(plain.id)).status).toBe('deleting');
      expect(await roleCount(plain.id)).toBe(0);
      expect(await policyVersion()).toBeGreaterThan(versionBefore);
      const job = await jobRow(key);
      expect(job).toMatchObject({
        user_id: plain.id,
        status: 'queued',
        attempts: 0,
      });
      expect(job.tombstone_email).toMatch(
        /^deleted\.[0-9a-f]{32}@example\.invalid$/,
      );
      expect((await challengeRow(challengeId)).consumed_reason).toBe(
        'confirmed',
      );
      const emailChallenge = await db.query<{ consumed_reason: string }[]>(
        'SELECT consumed_reason FROM email_change_challenges WHERE user_id = $1',
        [plain.id],
      );
      expect(emailChallenge[0].consumed_reason).toBe('user_inactive');
    });

    it('the next request with the old access token → 401 (access ends at once)', async () => {
      const { challengeId, code } = await startOtp();
      expect(
        (await confirm(plain, newKey(), { challengeId, code })).statusCode,
      ).toBe(202);

      const res = await me(plain);

      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: 'invalid_session' });
    });

    it('lost 202: the same key again → 202 with the same job, WITHOUT a session or a valid code', async () => {
      const { challengeId, code } = await startOtp();
      const key = newKey();
      expect(
        (await confirm(plain, key, { challengeId, code })).statusCode,
      ).toBe(202);

      const retry = await confirm(
        plain,
        key,
        { challengeId, code: wrongCode(code) },
        { cookie: false },
      );

      expect(retry.statusCode).toBe(202);
      expect(retry.json()).toEqual({
        jobId: key,
        status: 'queued',
        statusUrl: `/users/${plain.id}/deletion-status`,
      });
      expect(
        Number(
          (
            await db.query<{ n: string }[]>(
              'SELECT count(*) AS n FROM deletion_jobs',
            )
          )[0].n,
        ),
      ).toBe(1);
    });

    it("the key of another target's job → 409, nothing changes", async () => {
      const key = newKey();
      expect((await adminDelete(admin, plain.id, key)).statusCode).toBe(202);
      const { challengeId, code } = await startOtp(admin);

      const res = await confirm(admin, key, { challengeId, code });

      expect(res.statusCode).toBe(409);
      expect((await userRow(admin.id)).status).toBe('active');
    });

    it('magic link: 202', async () => {
      overrideConfig(app, { DELETION_CONFIRMATION_METHOD: 'magic_link' });
      expect((await startChallenge(plain)).statusCode).toBe(202);
      const token = deletionTokenFrom(await latestEmailTo(plain.email));

      const res = await confirm(plain, newKey(), { token });

      expect(res.statusCode).toBe(202);
      expect((await userRow(plain.id)).status).toBe('deleting');
    });

    it('wrong code: 400 and attempts++; the 5th wrong one consumes it; then 429; the user stays active', async () => {
      const { challengeId, code } = await startOtp();
      const bad = { challengeId, code: wrongCode(code) };

      for (let i = 1; i <= 5; i++) {
        expect((await confirm(plain, newKey(), bad)).statusCode).toBe(400);
      }
      expect(await challengeRow(challengeId)).toMatchObject({
        attempts: 5,
        consumed_reason: 'attempts_exhausted',
      });
      expect(
        (await confirm(plain, newKey(), { challengeId, code })).statusCode,
      ).toBe(429);
      expect((await userRow(plain.id)).status).toBe('active');
    });

    it('an expired challenge (10 min) → 400, attempts unchanged', async () => {
      const { challengeId, code } = await startOtp();
      await age(challengeId, 601);

      expect(
        (await confirm(plain, newKey(), { challengeId, code })).statusCode,
      ).toBe(400);
      expect((await challengeRow(challengeId)).attempts).toBe(0);
    });

    it('the last active rbac@manage holder → 409, no job, still active, the challenge stays usable', async () => {
      const { challengeId, code } = await startOtp(admin);
      const key = newKey();

      const res = await confirm(admin, key, { challengeId, code });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'conflict' });
      expect(await jobRow(key)).toBeUndefined();
      expect((await userRow(admin.id)).status).toBe('active');
      expect(await roleCount(admin.id)).toBeGreaterThan(0);
      expect((await challengeRow(challengeId)).consumed_reason).toBeNull();

      // With a second manager, the same code now works.
      await grantPermission(app, plain.id, 'rbac', 'manage');
      expect(
        (await confirm(admin, key, { challengeId, code })).statusCode,
      ).toBe(202);
    });

    it('a job created meanwhile under another key → consumes the challenge as job_exists, 202 with THAT job', async () => {
      const { challengeId, code } = await startOtp();
      const otherKey = newKey();
      await db.query(
        `INSERT INTO deletion_jobs (id, user_id, tombstone_email, next_attempt_at) VALUES ($1, $2, $3, now())`,
        [otherKey, plain.id, `deleted.${newKey()}@example.invalid`],
      );

      const res = await confirm(plain, newKey(), { challengeId, code });

      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ jobId: otherKey });
      expect((await challengeRow(challengeId)).consumed_reason).toBe(
        'job_exists',
      );
    });

    it('Idempotency-Key missing or malformed → 400', async () => {
      const { challengeId, code } = await startOtp();
      for (const key of [
        null,
        'A'.repeat(32),
        'a'.repeat(31),
        'g'.repeat(32),
      ]) {
        const res = await confirm(plain, key, { challengeId, code });
        expect(res.statusCode).toBe(400);
      }
      expect((await userRow(plain.id)).status).toBe('active');
    });

    it("a new key without a session → 401; someone else's id → 403", async () => {
      const { challengeId, code } = await startOtp();

      expect(
        (
          await confirm(
            plain,
            newKey(),
            { challengeId, code },
            { cookie: false },
          )
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await confirm(
            admin,
            newKey(),
            { challengeId, code },
            { userId: plain.id },
          )
        ).statusCode,
      ).toBe(403);
      expect((await userRow(plain.id)).status).toBe('active');
    });

    it('a cross-site request from an untrusted origin → 403 csrf_rejected', async () => {
      const { challengeId, code } = await startOtp();

      const res = await app.inject({
        method: 'POST',
        url: `/users/${plain.id}/deletion-confirm`,
        cookies: { access_token: plain.token },
        headers: { 'idempotency-key': newKey(), origin: 'https://evil.test' },
        payload: { challengeId, code },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'csrf_rejected' });
    });

    it('body with both variants → 400 before anything else', async () => {
      const res = await confirm(plain, newKey(), {
        challengeId: randomUUID(),
        code: '123456',
        token: `${randomUUID()}.${'a'.repeat(43)}`,
      });
      expect(res.statusCode).toBe(400);
    });
  });

  // ───────────────────────────── Step B6: admin DELETE ─────────────────────────────

  describe('DELETE /users/{id}', () => {
    it('202 queued; the target is deleting, loses its roles and its session, and gets no email', async () => {
      const live = await startOtp();
      const key = newKey();

      const res = await adminDelete(admin, plain.id, key);

      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({
        jobId: key,
        status: 'queued',
        statusUrl: `/users/${plain.id}/deletion-status`,
      });
      expect((await userRow(plain.id)).status).toBe('deleting');
      expect(await roleCount(plain.id)).toBe(0);
      expect((await me(plain)).statusCode).toBe(401);
      expect((await challengeRow(live.challengeId)).consumed_reason).toBe(
        'user_inactive',
      );
      expect(await countEmailsTo(plain.email)).toBe(1); // only the challenge from before
    });

    it('own id → 403 self_confirmation_required, even for an admin', async () => {
      const res = await adminDelete(admin, admin.id, newKey());

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'self_confirmation_required' });
      expect((await userRow(admin.id)).status).toBe('active');
    });

    it('without users@delete_any → 403, for an existing AND an unknown id (no enumeration)', async () => {
      const existing = await adminDelete(plain, admin.id, newKey());
      const unknown = await adminDelete(plain, randomUUID(), newKey());

      expect(existing.statusCode).toBe(403);
      expect(unknown.statusCode).toBe(403);
      expect(existing.json()).toEqual(unknown.json());
    });

    it('the ownership.denied line carries no actor id (deletion doc 1.5)', async () => {
      const warnings: string[] = [];
      jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation((m: unknown) => void warnings.push(String(m)));

      expect((await adminDelete(plain, admin.id, newKey())).statusCode).toBe(
        403,
      );
      expect((await statusAsAdmin(plain, admin.id)).statusCode).toBe(403);

      const denied = warnings.filter((w) => w.startsWith('ownership.denied'));
      expect(denied).toHaveLength(2);
      for (const line of denied) {
        expect(line).not.toContain('actorUserId');
        expect(line).not.toContain(plain.id);
      }
    });

    it('unknown or non-UUID target → 404 (after both permissions)', async () => {
      expect(
        (await adminDelete(admin, randomUUID(), newKey())).statusCode,
      ).toBe(404);
      expect(
        (await adminDelete(admin, 'not-a-uuid', newKey())).statusCode,
      ).toBe(404);
    });

    it('Idempotency-Key missing → 400', async () => {
      expect((await adminDelete(admin, plain.id, null)).statusCode).toBe(400);
    });

    it('repeat: the same key → the same job; another key → still the one existing job', async () => {
      const key = newKey();
      expect((await adminDelete(admin, plain.id, key)).statusCode).toBe(202);

      const same = await adminDelete(admin, plain.id, key);
      const other = await adminDelete(admin, plain.id, newKey());

      expect(same.statusCode).toBe(202);
      expect(other.statusCode).toBe(202);
      expect(same.json()).toMatchObject({ jobId: key });
      expect(other.json()).toMatchObject({ jobId: key });
    });

    it("the key of another target's job → 409", async () => {
      const third = await registerAndLogin();
      const key = newKey();
      expect((await adminDelete(admin, plain.id, key)).statusCode).toBe(202);

      const res = await adminDelete(admin, third.id, key);

      expect(res.statusCode).toBe(409);
      expect((await userRow(third.id)).status).toBe('active');
    });

    it('failed → requeued: same job, same tombstone, attempts and error cleared', async () => {
      const key = newKey();
      expect((await adminDelete(admin, plain.id, key)).statusCode).toBe(202);
      const tombstone = (await jobRow(key)).tombstone_email;
      await db.query(
        `UPDATE deletion_jobs SET status = 'failed', attempts = 5, next_attempt_at = NULL,
           last_error_code = 'storage_unavailable' WHERE id = $1`,
        [key],
      );

      const res = await adminDelete(admin, plain.id, newKey());

      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ jobId: key, status: 'queued' });
      expect(await jobRow(key)).toMatchObject({
        status: 'queued',
        attempts: 0,
        last_error_code: null,
        lease_until: null,
        tombstone_email: tombstone,
      });
    });

    it('deleting without a job → 503 (consistency violation)', async () => {
      await db.query(`UPDATE users SET status = 'deleting' WHERE id = $1`, [
        plain.id,
      ]);

      const res = await adminDelete(admin, plain.id, newKey());

      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'service_unavailable' });
    });

    it('a pending user can be deleted', async () => {
      await db.query(`UPDATE users SET status = 'pending' WHERE id = $1`, [
        plain.id,
      ]);
      expect((await adminDelete(admin, plain.id, newKey())).statusCode).toBe(
        202,
      );
    });

    it('the only active rbac@manage holder → 409, nothing changes', async () => {
      // `deleter` may delete anyone but does not manage RBAC: `admin` is the only manager.
      const deleter = await registerAndLogin();
      await grantPermission(app, deleter.id, 'users', 'delete');
      await grantPermission(app, deleter.id, 'users', 'delete_any');
      const key = newKey();

      const res = await adminDelete(deleter, admin.id, key);

      expect(res.statusCode).toBe(409);
      expect((await userRow(admin.id)).status).toBe('active');
      expect(await jobRow(key)).toBeUndefined();
    });
  });

  // ───────────────────────────── Step B7: status ─────────────────────────────

  describe('GET /users/{id}/deletion-status', () => {
    const acceptSelf = async () => {
      const { challengeId, code } = await startOtp();
      const key = newKey();
      expect(
        (await confirm(plain, key, { challengeId, code })).statusCode,
      ).toBe(202);
      return key;
    };

    it('Self, by receipt, no cookie: 200 with exactly the minimal fields', async () => {
      const key = await acceptSelf();

      const res = await statusByReceipt(plain.id, key);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        jobId: key,
        status: 'queued',
        createdAt: anyString,
        updatedAt: anyString,
        finishedAt: null,
      });
    });

    it('a receipt for another target, an unknown or a malformed receipt → the same 404', async () => {
      const key = await acceptSelf();

      const mismatch = await statusByReceipt(admin.id, key);
      const unknown = await statusByReceipt(plain.id, newKey());
      const malformed = await statusByReceipt(plain.id, 'not-a-receipt');

      for (const res of [mismatch, unknown, malformed]) {
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual(mismatch.json());
      }
    });

    it('with the receipt, a cookie is not read (even a dead one)', async () => {
      const key = await acceptSelf();
      const res = await app.inject({
        method: 'GET',
        url: `/users/${plain.id}/deletion-status`,
        headers: { 'deletion-receipt': key },
        cookies: { access_token: 'garbage' },
      });
      expect(res.statusCode).toBe(200);
    });

    it('Admin, no receipt: 200 for another user; 404 when that user has no job', async () => {
      const key = await acceptSelf();

      const found = await statusAsAdmin(admin, plain.id);
      expect(found.statusCode).toBe(200);
      expect(found.json()).toMatchObject({ jobId: key });

      const other = await registerAndLogin();
      expect((await statusAsAdmin(admin, other.id)).statusCode).toBe(404);
      expect((await statusAsAdmin(admin, randomUUID())).statusCode).toBe(404);
    });

    it('Admin on the own id → 403 (Self uses the receipt)', async () => {
      expect((await statusAsAdmin(admin, admin.id)).statusCode).toBe(403);
    });

    it('without users@delete_any → 403; without any session → 401', async () => {
      expect((await statusAsAdmin(plain, admin.id)).statusCode).toBe(403);
      const anonymous = await app.inject({
        method: 'GET',
        url: `/users/${plain.id}/deletion-status`,
      });
      expect(anonymous.statusCode).toBe(401);
    });
  });

  // ───────────────────────────── Step B8: worker + final anonymization ─────────────────────────────

  describe('DeletionWorker (real Postgres + local storage)', () => {
    const STORAGE_ROOT = process.env.STORAGE_LOCAL_ROOT!;
    const tick = () => app.get(DeletionWorker).tick();

    /** A consistent photo: row key + object on disk. */
    const givePhoto = async (userId: string) => {
      const key = `users/${userId}/del-${randomUUID()}.webp`;
      const path = join(STORAGE_ROOT, key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, Buffer.from('webp-bytes'));
      await db.query('UPDATE users SET photo_key = $1 WHERE id = $2', [
        key,
        userId,
      ]);
      return path;
    };
    const exists = (path: string) =>
      access(path).then(
        () => true,
        () => false,
      );

    it('full success: photo gone, row anonymized, challenges deleted, job succeeded, status reports it', async () => {
      const photo = await givePhoto(plain.id);
      const { challengeId, code } = await startOtp();
      const key = newKey();
      expect(
        (await confirm(plain, key, { challengeId, code })).statusCode,
      ).toBe(202);
      const tombstone = (await jobRow(key)).tombstone_email;

      const summary = await tick();

      expect(summary).toEqual({
        claimed: 1,
        succeeded: 1,
        retried: 0,
        failed: 0,
      });
      expect(await exists(photo)).toBe(false);
      expect(await userRow(plain.id)).toEqual({
        email: tombstone,
        status: 'deleted',
        password_hash: null,
        display_name: null,
        photo_key: null,
      });
      const left = await db.query<{ n: string }[]>(
        `SELECT (SELECT count(*) FROM deletion_challenges WHERE user_id = $1)
              + (SELECT count(*) FROM login_challenges WHERE user_id = $1)
              + (SELECT count(*) FROM email_change_challenges WHERE user_id = $1)
              + (SELECT count(*) FROM registration_challenges WHERE user_id = $1) AS n`,
        [plain.id],
      );
      expect(Number(left[0].n)).toBe(0);
      expect(await jobRow(key)).toMatchObject({
        status: 'succeeded',
        lease_until: null,
      });

      const status = await statusByReceipt(plain.id, key);
      expect(status.json()).toMatchObject({
        status: 'succeeded',
        finishedAt: anyString,
      });

      // Idempotent: nothing left to claim, nothing changes.
      expect(await tick()).toEqual({
        claimed: 0,
        succeeded: 0,
        retried: 0,
        failed: 0,
      });
    });

    it("login_failures eraser: the account's failed-login rows (every IP) are gone; other emails' rows stay", async () => {
      const failLogin = (email: string, remoteAddress: string) =>
        app.inject({
          method: 'POST',
          url: '/auth/login',
          remoteAddress,
          payload: { email, password: 'not the password 1' },
        });
      // Before the deletion: from two IPs for plain, one for admin (must survive).
      for (const ip of ['10.0.0.1', '10.0.0.2']) {
        expect((await failLogin(plain.email, ip)).statusCode).toBe(401);
      }
      expect((await failLogin(admin.email, '10.0.0.3')).statusCode).toBe(401);
      const hash = (email: string) => app.get(LoginFailures).emailHash(email);
      const rowsFor = async (email: string) =>
        Number(
          (
            await db.query<{ n: string }[]>(
              'SELECT count(*) AS n FROM login_failures WHERE email_hash = $1',
              [hash(email)],
            )
          )[0].n,
        );
      expect(await rowsFor(plain.email)).toBe(2);

      const key = newKey();
      expect((await adminDelete(admin, plain.id, key)).statusCode).toBe(202);
      // While `deleting`, the original email still logs failures: the eraser takes those too.
      expect((await failLogin(plain.email, '10.0.0.4')).statusCode).toBe(401);
      expect(await rowsFor(plain.email)).toBe(3);

      expect((await tick()).succeeded).toBe(1);

      expect(await rowsFor(plain.email)).toBe(0);
      expect(await rowsFor(admin.email)).toBe(1);
      expect((await jobRow(key)).status).toBe('succeeded');
    });

    it("transformations eraser: the account's history is gone, other users' stays; no row can be added after acceptance", async () => {
      const convert = (userId: string) =>
        app.get(TransformationRecorder).record({
          id: randomUUID(),
          userId,
          type: TransformationType.File,
          sourceFormat: 'csv',
          targetFormat: 'json',
          inputSize: 10,
          startedAt: new Date(),
          durationMs: 5,
          outcome: { status: 'success', outputSize: 20 },
        });
      const historyOf = async (userId: string) =>
        Number(
          (
            await db.query<{ n: string }[]>(
              'SELECT count(*) AS n FROM transformations WHERE user_id = $1',
              [userId],
            )
          )[0].n,
        );
      for (const id of [plain.id, plain.id, admin.id]) {
        expect(await convert(id)).toBe('recorded');
      }

      const key = newKey();
      expect((await adminDelete(admin, plain.id, key)).statusCode).toBe(202);
      // A conversion that was still running when the deletion was accepted.
      expect(await convert(plain.id)).toBe('user_inactive');
      expect(await historyOf(plain.id)).toBe(2);

      expect((await tick()).succeeded).toBe(1);

      expect(await historyOf(plain.id)).toBe(0);
      expect(await historyOf(admin.id)).toBe(1);
      expect((await jobRow(key)).status).toBe('succeeded');
      // A repeated call, as after a crashed run, still succeeds.
      expect(
        (await app.get(TransformationsEraser).erase(plain.id)).result,
      ).toBe('succeeded');
    });

    describe('saved conversion results (transformations plan D2)', () => {
      const save = async (userId: string) => {
        const id = randomUUID();
        const key = `transformations/${id}`;
        const written = await app
          .get(StorageAdapter)
          .write(key, Buffer.from('result'), 'application/json');
        expect(written.status).toBe('written');
        await db.query(
          `INSERT INTO transformations (id, user_id, type, source_format, target_format, status,
             input_size, output_size, duration_ms, created_at, completed_at, stored_file_key, storage_status,
             stored_file_until)
           VALUES ($1, $2, 'file', 'csv', 'json', 'success', 1, 6, 1, now(), now(), $3, 'available',
             now() + interval '1 day')`,
          [id, userId, key],
        );
        return key;
      };
      const isStored = async (key: string) => {
        const found = await app.get(StorageAdapter).read(key);
        if (found.status === 'found') found.stream.destroy();
        return found.status === 'found';
      };
      const rowsOf = (userId: string) =>
        db.query<unknown[]>(
          'SELECT 1 FROM transformations WHERE user_id = $1',
          [userId],
        );

      it("the user's files and rows are gone, another user's stay", async () => {
        const mine = [await save(plain.id), await save(plain.id)];
        const foreign = await save(admin.id);
        const job = newKey();
        await adminDelete(admin, plain.id, job);

        expect((await tick()).succeeded).toBe(1);

        for (const key of mine) expect(await isStored(key)).toBe(false);
        expect(await rowsOf(plain.id)).toEqual([]);
        expect(await isStored(foreign)).toBe(true);
        expect(await rowsOf(admin.id)).toHaveLength(1);
        await app.get(StorageAdapter).delete(foreign);
      });

      it('storage down: the row survives with its key, and the retry finishes the job', async () => {
        const key = await save(plain.id);
        const job = newKey();
        await adminDelete(admin, plain.id, job);
        const down = jest
          .spyOn(app.get(StorageAdapter), 'delete')
          .mockResolvedValue({ status: 'unavailable' });

        expect((await tick()).retried).toBe(1);
        expect(await rowsOf(plain.id)).toHaveLength(1);
        expect((await jobRow(job)).last_error_code).toBe('storage_unavailable');

        down.mockRestore();
        await db.query(
          'UPDATE deletion_jobs SET next_attempt_at = now() WHERE id = $1',
          [job],
        );
        expect((await tick()).succeeded).toBe(1);
        expect(await isStored(key)).toBe(false);
        expect(await rowsOf(plain.id)).toEqual([]);
      });
    });

    it('the old email can register again: a NEW id, and nothing of the old account', async () => {
      expect((await adminDelete(admin, plain.id, newKey())).statusCode).toBe(
        202,
      );
      await tick();

      const again = await app.inject({
        method: 'POST',
        url: '/auth/register',
        payload: { email: plain.email, password: PASSWORD },
      });

      expect(again.statusCode).toBe(201);
      const newId = again.json<{ id: string }>().id;
      expect(newId).not.toBe(plain.id);
      expect(await roleCount(plain.id)).toBe(0);
      // Only the default role of a fresh activation, never the old account's assignments.
      const roles = await db.query<{ name: string }[]>(
        `SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1`,
        [newId],
      );
      expect(roles.map((r) => r.name)).toEqual(['user']);
      expect((await statusAsAdmin(admin, newId)).statusCode).toBe(404);
    });

    it('storage down: retry in a minute with a safe code, the user stays deleting, then succeeds', async () => {
      const photo = await givePhoto(plain.id);
      const key = newKey();
      expect((await adminDelete(admin, plain.id, key)).statusCode).toBe(202);
      const storage = app.get(StorageAdapter);
      const down = jest
        .spyOn(storage, 'delete')
        .mockResolvedValue({ status: 'unavailable' });

      expect((await tick()).retried).toBe(1);
      expect(await jobRow(key)).toMatchObject({
        status: 'queued',
        attempts: 1,
        last_error_code: 'storage_unavailable',
        lease_until: null,
      });
      expect((await userRow(plain.id)).status).toBe('deleting');
      // Not due yet: the 1-minute pause.
      expect((await tick()).claimed).toBe(0);

      down.mockRestore();
      await db.query(
        `UPDATE deletion_jobs SET next_attempt_at = now() WHERE id = $1`,
        [key],
      );
      expect((await tick()).succeeded).toBe(1);
      expect(await exists(photo)).toBe(false);
      expect((await userRow(plain.id)).status).toBe('deleted');
    });

    it('five failed runs → failed; the user stays deleting; an admin DELETE requeues it', async () => {
      await givePhoto(plain.id);
      const key = newKey();
      expect((await adminDelete(admin, plain.id, key)).statusCode).toBe(202);
      jest
        .spyOn(app.get(StorageAdapter), 'delete')
        .mockResolvedValue({ status: 'unavailable' });

      for (let run = 1; run <= 5; run++) {
        await db.query(
          `UPDATE deletion_jobs SET next_attempt_at = now() WHERE id = $1 AND status = 'queued'`,
          [key],
        );
        await tick();
      }

      expect(await jobRow(key)).toMatchObject({
        status: 'failed',
        attempts: 5,
      });
      expect((await userRow(plain.id)).status).toBe('deleting');
      expect((await statusByReceipt(plain.id, key)).json()).toMatchObject({
        status: 'failed',
        finishedAt: null,
      });

      const requeue = await adminDelete(admin, plain.id, newKey());
      expect(requeue.json()).toMatchObject({ jobId: key, status: 'queued' });
    });

    // ───────────── doc 1.5: one full Self + Admin flow, every log line checked ─────────────

    /**
     * Captures every line written through a Nest `Logger` instance (all levels), from the guards,
     * throttlers, services, worker, storage and mail alike. Nothing is printed while it is active.
     */
    const captureLogs = () => {
      const lines: string[] = [];
      for (const level of [
        'log',
        'warn',
        'error',
        'debug',
        'verbose',
      ] as const) {
        jest
          .spyOn(Logger.prototype, level)
          .mockImplementation((...args: unknown[]) => {
            lines.push(args.map(String).join(' '));
          });
      }
      return lines;
    };

    /** A value that must never appear; digits-only values must not touch other digits (versions). */
    const occursIn = (line: string, value: string) =>
      /^\d+$/.test(value)
        ? new RegExp(`(?<!\\d)${value}(?!\\d)`).test(line)
        : line.includes(value);

    it('doc 1.5: no log line of a full Self + Admin flow carries an identifier or a secret', async () => {
      // ── setup (outside the capture: registration/login have their own audit, with ids) ──
      const other = await registerAndLogin();
      await givePhoto(plain.id);
      await givePhoto(other.id);
      const photoKeys = [
        (await userRow(plain.id)).photo_key!,
        (await userRow(other.id)).photo_key!,
      ];
      const selfKey = newKey();
      const adminKey = newKey();

      const lines = captureLogs();

      // ── Self: initiate, resend, a wrong code, confirm, a repeat ──
      const first = await startOtp();
      await age(first.challengeId, 61);
      const resent = await resendChallenge(plain, first.challengeId);
      expect(resent.statusCode).toBe(202);
      const code = deletionOtpFrom(await latestEmailTo(plain.email, 2));
      const { challengeId } = first;
      expect(
        (
          await confirm(plain, selfKey, {
            challengeId,
            code: wrongCode(code),
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (await confirm(plain, selfKey, { challengeId, code })).statusCode,
      ).toBe(202);
      expect(
        (await confirm(plain, selfKey, { challengeId, code })).statusCode,
      ).toBe(202);

      // ── login while `deleting` (the original email is still on the row): the right password, then
      // wrong ones until the (email, IP) limiter answers 429 ──
      const loginAs = (password: string) =>
        app.inject({
          method: 'POST',
          url: '/auth/login',
          payload: { email: plain.email, password },
        });
      expect((await loginAs(PASSWORD)).statusCode).toBe(401);
      for (let n = 2; n <= MAX_LOGIN_FAILURES; n++) {
        expect((await loginAs(`wrong password ${n}`)).statusCode).toBe(401);
      }
      expect((await loginAs(PASSWORD)).statusCode).toBe(429);

      // ── refusals: Self-only, *_any missing, key conflict, wrong receipt ──
      expect((await startChallenge(other)).statusCode).toBe(202);
      expect(
        (await post(other.token, `/users/${admin.id}/deletion-challenge`))
          .statusCode,
      ).toBe(403);
      expect((await adminDelete(other, admin.id, newKey())).statusCode).toBe(
        403,
      );
      expect((await statusAsAdmin(other, admin.id)).statusCode).toBe(403);
      expect((await adminDelete(admin, admin.id, newKey())).statusCode).toBe(
        403,
      );
      expect((await adminDelete(admin, other.id, selfKey)).statusCode).toBe(
        409,
      );
      expect((await statusByReceipt(plain.id, newKey())).statusCode).toBe(404);

      // ── Admin: accept (consumes other's live challenge), repeat ──
      expect((await adminDelete(admin, other.id, adminKey)).statusCode).toBe(
        202,
      );
      expect((await adminDelete(admin, other.id, newKey())).statusCode).toBe(
        202,
      );

      // ── worker: one retry for both, then other's job fails, then requeue + success ──
      const storage = jest
        .spyOn(app.get(StorageAdapter), 'delete')
        .mockResolvedValue({ status: 'unavailable' });
      expect((await tick()).retried).toBe(2);
      for (let run = 2; run <= 5; run++) {
        await db.query(
          `UPDATE deletion_jobs SET next_attempt_at = now() WHERE id = $1 AND status = 'queued'`,
          [adminKey],
        );
        await tick();
      }
      expect((await jobRow(adminKey)).status).toBe('failed');
      storage.mockRestore();

      expect((await adminDelete(admin, other.id, newKey())).statusCode).toBe(
        202,
      );
      await db.query(
        `UPDATE deletion_jobs SET next_attempt_at = now() WHERE status = 'queued'`,
      );
      expect((await tick()).succeeded).toBe(2);
      expect((await statusByReceipt(plain.id, selfKey)).json()).toMatchObject({
        status: 'succeeded',
      });
      expect((await statusAsAdmin(admin, other.id)).statusCode).toBe(200);

      // ── the check ──
      const tombstones = [
        (await jobRow(selfKey)).tombstone_email,
        (await jobRow(adminKey)).tombstone_email,
      ];
      const forbidden: Record<string, string> = {
        'plain.id': plain.id,
        'plain.email': plain.email,
        'other.id': other.id,
        'other.email': other.email,
        'admin.id': admin.id,
        'admin.email': admin.email,
        'plain.token': plain.token,
        'other.token': other.token,
        'admin.token': admin.token,
        selfKey,
        adminKey,
        challengeId,
        otp: code,
        'wrong otp': wrongCode(code),
        'tombstone (self)': tombstones[0],
        'tombstone (admin)': tombstones[1],
        'photo key (self)': photoKeys[0],
        'photo key (admin)': photoKeys[1],
        'emailHash (self)': app.get(LoginFailures).emailHash(plain.email),
        // `app.inject` comes from 127.0.0.1: the limiter stores it, the log must not.
        ip: '127.0.0.1',
        // Field names that only an id-carrying line would write.
        actorUserId: 'actorUserId',
        targetUserId: 'targetUserId',
        'email=': 'email=',
      };
      const leaks = lines.flatMap((line) =>
        Object.entries(forbidden)
          .filter(([, value]) => occursIn(line, value))
          .map(([name]) => `${name} in: ${line}`),
      );
      expect(leaks).toEqual([]);

      // And the capture really saw the flow (an empty capture would pass the check above).
      for (const event of [
        'deletion_challenge.created',
        'deletion_challenge.resent',
        'deletion_challenge.wrong_code',
        'deletion_challenge.consumed reason=confirmed',
        'deletion.accepted mode=self',
        'deletion.accepted mode=admin',
        'deletion.deleting',
        'deletion.repeat mode=self',
        'deletion.repeat mode=admin',
        'deletion.key_conflict',
        'deletion_job.claimed',
        'deletion_job.retry',
        'deletion_job.failed',
        'deletion_job.requeued',
        'deletion_job.succeeded',
        'deletion.deleted',
        'ownership.denied',
        'login.failed reason=user_inactive',
        'login.failed reason=wrong_password',
        'login.rate_limited limiter=email_ip',
      ]) {
        expect(lines.some((line) => line.startsWith(event))).toBe(true);
      }
    });

    it('an expired lease makes a running job claimable again (a crashed run is taken over)', async () => {
      const key = newKey();
      expect((await adminDelete(admin, plain.id, key)).statusCode).toBe(202);
      await db.query(
        `UPDATE deletion_jobs SET status = 'running', attempts = 1, next_attempt_at = NULL,
           lease_until = now() - interval '1 second' WHERE id = $1`,
        [key],
      );

      expect(await tick()).toMatchObject({ claimed: 1, succeeded: 1 });
      expect(await jobRow(key)).toMatchObject({
        status: 'succeeded',
        attempts: 2,
      });
    });
  });

  // ───────────────────────────── Step B9: role assignment guard ─────────────────────────────

  it('assigning roles to a deleting user → 409 (deletion doc "Dependencies")', async () => {
    expect((await adminDelete(admin, plain.id, newKey())).statusCode).toBe(202);
    const { userRoleId } = (
      await db.query<{ userRoleId: string }[]>(
        `SELECT id AS "userRoleId" FROM roles WHERE name = 'user'`,
      )
    )[0];

    const res = await app.inject({
      method: 'PUT',
      url: `/admin/rbac/users/${plain.id}/roles`,
      cookies: { access_token: admin.token },
      payload: { roleIds: [userRoleId] },
    });

    expect(res.statusCode).toBe(409);
    expect(await roleCount(plain.id)).toBe(0);
  });

  // ─────────────────── scenario 1.2.3 + doc 1.4: refresh dies; erasers not ready → 503 ───────────────────

  it('after acceptance the refresh token from before also gets 401 (scenario 1.2.3)', async () => {
    // A fresh login: the beforeEach helper keeps only the access token.
    const loginRes = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: plain.email, password: PASSWORD },
    });
    const cookie = (name: string) =>
      loginRes.cookies.find((c) => c.name === name)!.value;
    const session = { ...plain, token: cookie('access_token') };
    const refreshToken = cookie('refresh_token');
    const refresh = () =>
      app.inject({
        method: 'POST',
        url: '/auth/refresh',
        cookies: { refresh_token: refreshToken },
      });

    const { challengeId, code } = await startOtp(session);
    expect(
      (await confirm(session, newKey(), { challengeId, code })).statusCode,
    ).toBe(202);

    const res = await refresh();
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'invalid_session' });
    expect(res.cookies.find((c) => c.name === 'access_token')).toBeUndefined();
  });

  describe('eraser configuration not ready → 503 (doc 1.4)', () => {
    const notReady = () =>
      jest
        .spyOn(app.get(EraserRegistry), 'ready', 'get')
        .mockReturnValue(false);

    it('Self confirm → 503 and a full rollback: user active, challenge reusable; ready again → 202 with the same code and key', async () => {
      const { challengeId, code } = await startOtp();
      const key = newKey();
      const spy = notReady();

      const refused = await confirm(plain, key, { challengeId, code });

      expect(refused.statusCode).toBe(503);
      expect(refused.json()).toMatchObject({ code: 'service_unavailable' });
      expect((await userRow(plain.id)).status).toBe('active');
      expect(await jobRow(key)).toBeUndefined();
      expect(await challengeRow(challengeId)).toMatchObject({
        consumed_reason: null,
      });
      expect((await me(plain)).statusCode).toBe(200);

      spy.mockRestore();
      expect(
        (await confirm(plain, key, { challengeId, code })).statusCode,
      ).toBe(202);
    });

    it('admin DELETE → 503, nothing written; readiness reports the erasers down', async () => {
      notReady();
      const key = newKey();

      const refused = await adminDelete(admin, plain.id, key);

      expect(refused.statusCode).toBe(503);
      expect(await jobRow(key)).toBeUndefined();
      expect((await userRow(plain.id)).status).toBe('active');
      expect(await roleCount(plain.id)).toBeGreaterThan(0);
      const ready = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(ready.statusCode).toBe(503);
    });

    it('the worker claims nothing while not ready; the job waits and runs once ready', async () => {
      const key = newKey();
      expect((await adminDelete(admin, plain.id, key)).statusCode).toBe(202);
      const spy = notReady();
      const tick = () => app.get(DeletionWorker).tick();

      expect((await tick()).claimed).toBe(0);
      expect((await jobRow(key)).status).toBe('queued');

      spy.mockRestore();
      expect((await tick()).succeeded).toBe(1);
    });
  });

  // ───────────────────────────── per-user challenge budget (doc 1.6) ─────────────────────────────

  it('more than DELETION_CHALLENGE_RATE_LIMIT messages per hour → 429', async () => {
    overrideConfig(app, { DELETION_CHALLENGE_RATE_LIMIT: '2' });
    const fresh = await registerAndLogin();
    const first = await startOtp(fresh);
    await age(first.challengeId, 61);
    expect((await startChallenge(fresh)).statusCode).toBe(202);

    const third = await startChallenge(fresh);

    expect(third.statusCode).toBe(429);
    expect(third.json()).toMatchObject({ code: 'rate_limit_exceeded' });
  });
});
