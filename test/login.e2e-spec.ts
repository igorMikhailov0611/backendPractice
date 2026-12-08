import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTransport, SendMailOptions } from 'nodemailer';
import { DataSource } from 'typeorm';

import {
  MAIL_TRANSPORT,
  MailTransport,
} from '@/modules/mail/mail-transport.provider';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import {
  countEmailsTo,
  latestEmailTo,
  loginOtpFrom,
  loginTokenFrom,
} from './e2e/mailpit';

/**
 * Login flows end to end (plan step 15, mentor's auth doc §1.3): real Fastify app, real Postgres
 * (`*_test`), real SMTP to Mailpit. Codes and links are read from the delivered emails, never the API.
 */
describe('Login (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => resetDatabase(app));
  afterEach(() => jest.restoreAllMocks());

  const PASSWORD = 'correct horse 42';
  /** Unique per test: Mailpit keeps old messages, so a fresh address means "only this test's emails". */
  const newEmail = (tag: string) => `login-${tag}-${randomUUID()}@example.com`;

  /**
   * An active user, registered with confirmation OFF. The override stays for the rest of the test:
   * harmless, login tests register only through here, and overrideConfig layers with the login
   * config each describe sets.
   */
  async function activeUser(tag: string): Promise<string> {
    const email = newEmail(tag);
    overrideConfig(app, { REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false' });
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email, password: PASSWORD },
    });
    expect(res.statusCode).toBe(201);
    return email;
  }

  const login = (email: string, password = PASSWORD) =>
    app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password },
    });
  const confirm = (payload: object) =>
    app.inject({ method: 'POST', url: '/auth/login/confirm', payload });
  const resend = (attemptId: string) =>
    app.inject({
      method: 'POST',
      url: '/auth/login/resend',
      payload: { attemptId },
    });

  const cookieNames = (res: Awaited<ReturnType<typeof login>>) =>
    res.cookies.map((c) => c.name).sort();

  /** A 6-digit code that is guaranteed to be wrong. */
  const wrongCodeFor = (code: string) =>
    code === '000000' ? '111111' : '000000';

  /** Moves the attempt's `last_sent_at` into the past: "61 s have passed" without waiting. */
  const backdate = (attemptId: string, seconds = 61) =>
    db.query(
      `UPDATE login_challenges
          SET last_sent_at = last_sent_at - make_interval(secs => $2)
        WHERE id = $1`,
      [attemptId, seconds],
    );

  const challengeRow = async (attemptId: string) => {
    const rows: {
      attempts: number;
      consumed_reason: string | null;
      secret_hash: string;
    }[] = await db.query(
      'SELECT attempts, consumed_reason, secret_hash FROM login_challenges WHERE id = $1',
      [attemptId],
    );
    return rows[0];
  };

  // Jest's asymmetric matchers are typed `any`; give them the type of the field they stand for.
  const anyString = expect.any(String) as string;
  const anyNumber = expect.any(Number) as number;

  describe('confirmation OFF', () => {
    let email: string;

    beforeEach(async () => {
      email = await activeUser('direct');
      overrideConfig(app, { LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false' });
    });

    it('right password → 204, no body, both cookies with the spec attributes', async () => {
      const res = await login(email);

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
      const access = res.cookies.find((c) => c.name === 'access_token')!;
      const refresh = res.cookies.find((c) => c.name === 'refresh_token')!;
      expect(access).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
        path: '/',
        maxAge: 900,
      });
      expect(refresh).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
        path: '/auth/refresh',
        maxAge: 2_592_000,
      });
      expect(access).not.toHaveProperty('domain');
    });

    it('unknown email, wrong password and a blocked user → the same 401 body, no cookies', async () => {
      const blocked = await activeUser('blocked');
      await db.query(`UPDATE users SET status = 'blocked' WHERE email = $1`, [
        blocked,
      ]);

      const responses = await Promise.all([
        login(newEmail('nobody')),
        login(email, 'wrong password 42'),
        login(blocked),
      ]);

      for (const res of responses) {
        expect(res.statusCode).toBe(401);
        expect(res.headers['set-cookie']).toBeUndefined();
      }
      const bodies = responses.map((r) => r.body);
      expect(new Set(bodies).size).toBe(1);
      expect(responses[0].json()).toEqual({
        statusCode: 401,
        code: 'invalid_credentials',
        message: 'Invalid email or password',
      });
    });

    it('5 wrong passwords → the 6th try is 429 even with the right password; only hashes stored', async () => {
      for (let i = 0; i < 5; i++) {
        expect((await login(email, 'wrong password 42')).statusCode).toBe(401);
      }

      const blocked = await login(email);
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json()).toMatchObject({ code: 'rate_limit_exceeded' });

      const rows: { email_hash: string }[] = await db.query(
        'SELECT email_hash FROM login_failures',
      );
      expect(rows).toHaveLength(5);
      for (const row of rows) {
        expect(row.email_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(row.email_hash).not.toContain(email);
      }
    });
  });

  describe('confirmation ON, OTP', () => {
    let email: string;

    beforeEach(async () => {
      email = await activeUser('otp');
      overrideConfig(app, {
        LOGIN_EMAIL_CONFIRMATION_ENABLED: 'true',
        LOGIN_EMAIL_CONFIRMATION_METHOD: 'otp',
      });
    });

    /** Logs in, returns the attemptId and the code from the email. */
    async function startOtp(atLeastEmails = 1) {
      const res = await login(email);
      expect(res.statusCode).toBe(202);
      const { attemptId } = res.json<{ attemptId: string }>();
      const code = loginOtpFrom(await latestEmailTo(email, atLeastEmails));
      expect(res.body).not.toContain(code);
      return { res, attemptId, code };
    }

    it('202 without cookies or the code; wrong ×4, then the emailed code → 204 + cookies', async () => {
      const { res, attemptId, code } = await startOtp();

      expect(res.json()).toEqual({
        confirmationRequired: true,
        method: 'otp',
        attemptId: anyString,
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      });
      expect(res.headers['set-cookie']).toBeUndefined();

      for (let i = 0; i < 4; i++) {
        const wrong = await confirm({ attemptId, code: wrongCodeFor(code) });
        expect(wrong.statusCode).toBe(400);
      }

      const ok = await confirm({ attemptId, code });
      expect(ok.statusCode).toBe(204);
      expect(cookieNames(ok)).toEqual(['access_token', 'refresh_token']);
      expect(await challengeRow(attemptId)).toMatchObject({
        consumed_reason: 'confirmed',
      });

      // Used once: the same code again is refused.
      expect((await confirm({ attemptId, code })).statusCode).toBe(400);
    });

    it('exhaustion: 5 wrong → 400 each; the right code → 429; resend → 429 too', async () => {
      const { attemptId, code } = await startOtp();

      for (let i = 0; i < 5; i++) {
        const wrong = await confirm({ attemptId, code: wrongCodeFor(code) });
        expect(wrong.statusCode).toBe(400);
      }
      expect(await challengeRow(attemptId)).toMatchObject({
        attempts: 5,
        consumed_reason: 'attempts_exhausted',
      });

      const right = await confirm({ attemptId, code });
      expect(right.statusCode).toBe(429);
      expect(right.headers['set-cookie']).toBeUndefined();

      // Exhaustion is final: not even resend revives it (unlike registration).
      await backdate(attemptId);
      expect((await resend(attemptId)).statusCode).toBe(429);
    });

    it('a second login within 60 s → 429 + Retry-After, no second email', async () => {
      await startOtp();

      const again = await login(email);

      expect(again.statusCode).toBe(429);
      expect(again.json()).toMatchObject({
        code: 'rate_limit_exceeded',
        retryAfterSeconds: anyNumber,
      });
      expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
      expect(await countEmailsTo(email)).toBe(1);
    });

    it('resend: 429 within 60 s; after it → 202 with the SAME attemptId; old code 400, new code 204', async () => {
      const { attemptId, code: oldCode } = await startOtp();

      expect((await resend(attemptId)).statusCode).toBe(429);

      await backdate(attemptId);
      const resent = await resend(attemptId);
      expect(resent.statusCode).toBe(202);
      expect(resent.json()).toMatchObject({ attemptId, method: 'otp' });

      const newCode = loginOtpFrom(await latestEmailTo(email, 2));
      if (newCode !== oldCode) {
        // 1-in-a-million chance the random code repeats; then "old fails" can't be shown.
        expect((await confirm({ attemptId, code: oldCode })).statusCode).toBe(
          400,
        );
      }
      expect((await confirm({ attemptId, code: newCode })).statusCode).toBe(
        204,
      );
    });

    it('a new login (after 60 s) replaces the live attempt: the old attemptId no longer works', async () => {
      const first = await startOtp();
      await backdate(first.attemptId);
      const second = await startOtp(2);

      // Login inserts a NEW row (resend would keep the id).
      expect(second.attemptId).not.toBe(first.attemptId);

      // The DB says why the first one is dead: replaced, not a wrong code.
      expect(await challengeRow(first.attemptId)).toMatchObject({
        consumed_reason: 'replaced',
      });

      // Over HTTP: its own correct code is refused, and resend can't revive it.
      const old = await confirm({
        attemptId: first.attemptId,
        code: first.code,
      });
      expect(old.statusCode).toBe(400);
      expect(old.headers['set-cookie']).toBeUndefined();
      expect((await resend(first.attemptId)).statusCode).toBe(400);

      // The live attempt works normally.
      const ok = await confirm({
        attemptId: second.attemptId,
        code: second.code,
      });
      expect(ok.statusCode).toBe(204);
      expect(cookieNames(ok)).toEqual(['access_token', 'refresh_token']);
    });

    it('SMTP down → 503 with attemptId + retryAfterSeconds (no secret); the attempt is kept; resend later works', async () => {
      // A real SMTP connection to a closed port: the same ECONNREFUSED a dead mail server gives.
      const transport = app.get<MailTransport>(MAIL_TRANSPORT);
      const deadSmtp = createTransport({ host: '127.0.0.1', port: 1 });
      const smtpDown = jest
        .spyOn(transport, 'sendMail')
        .mockImplementation(((mail: SendMailOptions) =>
          deadSmtp.sendMail(mail)) as never);

      const failed = await login(email);
      expect(failed.statusCode).toBe(503);
      const body = failed.json<Record<string, unknown>>();
      expect(body).toEqual({
        statusCode: 503,
        code: 'service_unavailable',
        message: 'Email service is unavailable',
        confirmationRequired: true,
        method: 'otp',
        attemptId: anyString,
        retryAfterSeconds: 60,
      });
      expect(failed.headers['retry-after']).toBe('60');
      expect(failed.headers['set-cookie']).toBeUndefined();

      const attemptId = body.attemptId as string;
      expect(await challengeRow(attemptId)).toMatchObject({
        consumed_reason: null,
      });

      smtpDown.mockRestore(); // Mailpit is "back"
      await backdate(attemptId);

      const resent = await resend(attemptId);
      expect(resent.statusCode).toBe(202);
      const code = loginOtpFrom(await latestEmailTo(email));
      expect((await confirm({ attemptId, code })).statusCode).toBe(204);
    });
  });

  describe('confirmation ON, magic link', () => {
    let email: string;

    beforeEach(async () => {
      email = await activeUser('link');
      overrideConfig(app, {
        LOGIN_EMAIL_CONFIRMATION_ENABLED: 'true',
        LOGIN_EMAIL_CONFIRMATION_METHOD: 'magic_link',
      });
    });

    it('POST the `attemptId.secret` from the link → 204 + cookies; the same link again → 400', async () => {
      const res = await login(email);
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ method: 'magic_link' });

      const token = loginTokenFrom(await latestEmailTo(email));
      const [attemptId, secret] = token.split('.');
      expect(attemptId).toBe(res.json<{ attemptId: string }>().attemptId);
      expect(res.body).not.toContain(secret);

      const ok = await confirm({ token });
      expect(ok.statusCode).toBe(204);
      expect(cookieNames(ok)).toEqual(['access_token', 'refresh_token']);

      expect((await confirm({ token })).statusCode).toBe(400);
    });

    it('a wrong secret for a real attemptId → 400, and the attempt still works afterwards (no counter)', async () => {
      const res = await login(email);
      const { attemptId } = res.json<{ attemptId: string }>();
      const token = loginTokenFrom(await latestEmailTo(email));

      for (let i = 0; i < 6; i++) {
        const wrong = await confirm({
          token: `${attemptId}.${'A'.repeat(43)}`,
        });
        expect(wrong.statusCode).toBe(400);
      }

      expect((await confirm({ token })).statusCode).toBe(204);
    });
  });
});
