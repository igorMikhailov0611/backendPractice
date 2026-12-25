import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTransport, SendMailOptions } from 'nodemailer';
import { DataSource } from 'typeorm';

import {
  MAIL_TRANSPORT,
  type MailTransport,
} from '@/modules/mail/mail-transport.provider';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import {
  countEmailsTo,
  emailChangeOtpFrom,
  emailChangeTokenFrom,
  latestEmailTo,
} from './e2e/mailpit';
import { seedRbac } from './e2e/rbac';

const anyString = expect.any(String) as unknown;

/**
 * Self email change over HTTP (update doc 1.3.2–1.3.3, plan Steps A6–A7): real Postgres, real SMTP to
 * Mailpit. Codes and links are read from the delivered messages, never from the API.
 * `admin` holds users@update_any; `plain` holds users@update only.
 */
describe('Email change (e2e, update Steps A6–A7)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let admin: { id: string; token: string; email: string };
  let plain: { id: string; token: string; email: string };

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
  });
  afterAll(async () => {
    await app.close();
  });

  const PASSWORD = 'correct horse 42';

  async function registerAndLogin() {
    const email = `ec-${randomUUID()}@example.com`;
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
      email,
    };
  }

  beforeEach(async () => {
    await resetDatabase(app);
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
      EMAIL_CHANGE_METHOD: 'otp',
    });
    admin = await registerAndLogin();
    plain = await registerAndLogin();
    await seedRbac(app, admin.id);
  });
  afterEach(() => jest.restoreAllMocks());

  const post = (token: string, url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      cookies: { access_token: token },
      payload,
    });
  const start = (who: { id: string; token: string }, newEmail: string) =>
    post(who.token, `/users/${who.id}/email-change`, { newEmail });
  const resend = (who: { id: string; token: string }, challengeId: string) =>
    post(who.token, `/users/${who.id}/email-change/resend`, { challengeId });
  const confirm = (who: { id: string; token: string }, body: object) =>
    post(who.token, `/users/${who.id}/email-change/confirm`, body);

  const newAddress = () => `new-${randomUUID()}@example.com`;

  const challengeRow = async (id: string) =>
    (
      await db.query<
        {
          attempts: number;
          consumed_reason: string | null;
          new_email: string;
          secret_hash: string;
        }[]
      >(
        'SELECT attempts, consumed_reason, new_email, secret_hash FROM email_change_challenges WHERE id = $1',
        [id],
      )
    )[0];

  /** Moves `last_sent_at` back, as if `seconds` had passed (the 60 s pause, the 10 min TTL). */
  const age = (challengeId: string, seconds: number) =>
    db.query(
      `UPDATE email_change_challenges SET last_sent_at = last_sent_at - make_interval(secs => $2) WHERE id = $1`,
      [challengeId, seconds],
    );

  const emailOf = async (id: string) =>
    (
      await db.query<{ email: string }[]>(
        'SELECT email FROM users WHERE id = $1',
        [id],
      )
    )[0].email;

  /** Starts a change for `plain` and returns the challenge id + the code from Mailpit. */
  const startOtp = async (address = newAddress()) => {
    const res = await start(plain, address);
    expect(res.statusCode).toBe(202);
    const { challengeId } = res.json<{ challengeId: string }>();
    const code = emailChangeOtpFrom(await latestEmailTo(address));
    return { challengeId, code, address };
  };

  // ───────────────────────────── Step A6: initiate ─────────────────────────────

  describe('POST /users/{id}/email-change', () => {
    it('202 with the safe fields only; the code goes to the NEW address, never the old one', async () => {
      const address = newAddress();

      const res = await start(plain, `  ${address.toUpperCase()} `);

      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({
        confirmationRequired: true,
        method: 'otp',
        challengeId: anyString,
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      });
      expect(res.body).not.toContain(address);
      expect(res.body).not.toContain(plain.email);
      expect(emailChangeOtpFrom(await latestEmailTo(address))).toMatch(
        /^\d{6}$/,
      );
      expect(await countEmailsTo(plain.email)).toBe(0);
      // Stored normalized; the email itself is unchanged until confirm.
      const row = await challengeRow(
        res.json<{ challengeId: string }>().challengeId,
      );
      expect(row.new_email).toBe(address);
      expect(await emailOf(plain.id)).toBe(plain.email);
    });

    it('EMAIL_CHANGE_METHOD=magic_link → a link with challengeId.secret in the fragment', async () => {
      overrideConfig(app, { EMAIL_CHANGE_METHOD: 'magic_link' });
      const address = newAddress();

      const res = await start(plain, address);

      expect(res.statusCode).toBe(202);
      expect(res.json<{ method: string }>().method).toBe('magic_link');
      const token = emailChangeTokenFrom(await latestEmailTo(address));
      expect(token.split('.')[0]).toBe(
        res.json<{ challengeId: string }>().challengeId,
      );
    });

    it.each([
      ['an admin', () => admin],
      ['a plain user', () => plain],
    ])(
      '%s on someone else’s id → 403 (Self only), no challenge',
      async (_, who) => {
        const actor = who();
        const target = actor === admin ? plain : admin;

        const res = await post(
          actor.token,
          `/users/${target.id}/email-change`,
          {
            newEmail: newAddress(),
          },
        );

        expect(res.statusCode).toBe(403);
        expect(res.json<{ code: string }>().code).toBe('permission_denied');
        expect(
          await db.query('SELECT 1 FROM email_change_challenges'),
        ).toHaveLength(0);
      },
    );

    it('an unknown id → the same 403 (no lookup)', async () => {
      const res = await post(
        plain.token,
        `/users/${randomUUID()}/email-change`,
        {
          newEmail: newAddress(),
        },
      );

      expect(res.statusCode).toBe(403);
    });

    it('the current address (any case) → 409', async () => {
      const res = await start(plain, plain.email.toUpperCase());

      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('conflict');
    });

    it('an address another user holds → 409, no message', async () => {
      const res = await start(plain, admin.email);

      expect(res.statusCode).toBe(409);
      expect(await countEmailsTo(admin.email)).toBe(0);
    });

    it.each([
      ['not an email', { newEmail: 'nope' }],
      ['missing', {}],
      ['a client-chosen method', { newEmail: 'x@example.com', method: 'otp' }],
    ])('%s → 400', async (_, payload) => {
      const res = await post(
        plain.token,
        `/users/${plain.id}/email-change`,
        payload,
      );

      expect(res.statusCode).toBe(400);
    });

    it('again within 60 s → 429 + Retry-After; after the pause → 202 and the old one is `replaced`', async () => {
      const first = await startOtp();

      const early = await start(plain, newAddress());
      expect(early.statusCode).toBe(429);
      expect(Number(early.headers['retry-after'])).toBeGreaterThan(0);

      await age(first.challengeId, 61);
      const later = await start(plain, newAddress());
      expect(later.statusCode).toBe(202);
      expect((await challengeRow(first.challengeId)).consumed_reason).toBe(
        'replaced',
      );
    });

    it('SMTP down → 503 with challengeId + retryAfterSeconds (no secret); resend later delivers', async () => {
      const transport = app.get<MailTransport>(MAIL_TRANSPORT);
      const deadSmtp = createTransport({ host: '127.0.0.1', port: 1 });
      const smtpDown = jest
        .spyOn(transport, 'sendMail')
        .mockImplementation(((mail: SendMailOptions) =>
          deadSmtp.sendMail(mail)) as never);
      const address = newAddress();

      const failed = await start(plain, address);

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
      const { challengeId } = failed.json<{ challengeId: string }>();
      expect((await challengeRow(challengeId)).consumed_reason).toBeNull();

      smtpDown.mockRestore();
      await age(challengeId, 61);
      const again = await resend(plain, challengeId);
      expect(again.statusCode).toBe(202);
      expect(emailChangeOtpFrom(await latestEmailTo(address))).toMatch(
        /^\d{6}$/,
      );
    });
  });

  // ───────────────────────────── Step A6: resend ─────────────────────────────

  describe('POST /users/{id}/email-change/resend', () => {
    it('after 60 s: 202, same challenge, new secret, attempts reset; the OLD code stops working', async () => {
      const { challengeId, code, address } = await startOtp();
      await confirm(plain, {
        challengeId,
        code: code === '000000' ? '111111' : '000000',
      });
      await age(challengeId, 61);
      const before = await challengeRow(challengeId);

      const res = await resend(plain, challengeId);

      expect(res.statusCode).toBe(202);
      expect(res.json<{ challengeId: string }>().challengeId).toBe(challengeId);
      const after = await challengeRow(challengeId);
      expect(after.secret_hash).not.toBe(before.secret_hash);
      expect(after.attempts).toBe(0);
      const newCode = emailChangeOtpFrom(await latestEmailTo(address, 2));
      if (newCode !== code) {
        const old = await confirm(plain, { challengeId, code });
        expect(old.statusCode).toBe(400);
      }
      const ok = await confirm(plain, { challengeId, code: newCode });
      expect(ok.statusCode).toBe(200);
    });

    it('within 60 s → 429 with retryAfterSeconds', async () => {
      const { challengeId } = await startOtp();

      const res = await resend(plain, challengeId);

      expect(res.statusCode).toBe(429);
      expect(
        res.json<{ retryAfterSeconds: number }>().retryAfterSeconds,
      ).toBeGreaterThan(0);
    });

    it('an expired challenge can still be resent (that is what resend is for)', async () => {
      const { challengeId } = await startOtp();
      await age(challengeId, 11 * 60);

      expect((await resend(plain, challengeId)).statusCode).toBe(202);
    });

    it('an unknown id, or another user’s challenge → 400', async () => {
      const mine = await startOtp();

      expect((await resend(plain, randomUUID())).statusCode).toBe(400);
      const viaOwnPath = await post(
        admin.token,
        `/users/${admin.id}/email-change/resend`,
        { challengeId: mine.challengeId },
      );
      expect(viaOwnPath.statusCode).toBe(400);
    });

    it.each([
      ['replaced', 400],
      ['confirmed', 400],
      ['user_inactive', 400],
      ['attempts_exhausted', 429],
      ['admin_override', 409],
      ['email_conflict', 409],
    ])('consumed as %s → %i', async (reason, status) => {
      const { challengeId } = await startOtp();
      await db.query(
        `UPDATE email_change_challenges SET consumed_at = now(), consumed_reason = $2,
           last_sent_at = now() - interval '2 minutes' WHERE id = $1`,
        [challengeId, reason],
      );

      expect((await resend(plain, challengeId)).statusCode).toBe(status);
    });
  });

  // ───────────────────────────── Step A7: confirm ─────────────────────────────

  describe('POST /users/{id}/email-change/confirm', () => {
    it('OTP: 200 safe profile with the new email; login works with it; a retry → 400', async () => {
      const { challengeId, code, address } = await startOtp();

      const res = await confirm(plain, { challengeId, code });

      expect(res.statusCode).toBe(200);
      expect(res.json<{ email: string }>().email).toBe(address);
      expect(await emailOf(plain.id)).toBe(address);
      expect((await challengeRow(challengeId)).consumed_reason).toBe(
        'confirmed',
      );
      const login = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: address, password: PASSWORD },
      });
      expect(login.statusCode).toBe(204);
      // The same JWT keeps working: it carries `sub`, not the email.
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/users/${plain.id}`,
            cookies: { access_token: plain.token },
          })
        ).statusCode,
      ).toBe(200);

      expect((await confirm(plain, { challengeId, code })).statusCode).toBe(
        400,
      );
    });

    it('magic link: 200 with `{ token }`', async () => {
      overrideConfig(app, { EMAIL_CHANGE_METHOD: 'magic_link' });
      const address = newAddress();
      await start(plain, address);
      const token = emailChangeTokenFrom(await latestEmailTo(address));

      const res = await confirm(plain, { token });

      expect(res.statusCode).toBe(200);
      expect(await emailOf(plain.id)).toBe(address);
    });

    it('an OTP challenge confirmed with a token shape → 400 (method must match)', async () => {
      const { challengeId } = await startOtp();

      const res = await confirm(plain, {
        token: `${challengeId}.${'A'.repeat(43)}`,
      });

      expect(res.statusCode).toBe(400);
    });

    it('the 5th wrong OTP → 400 and consumes as attempts_exhausted; the next → 429', async () => {
      const { challengeId, code } = await startOtp();
      const wrong = code === '000000' ? '111111' : '000000';

      for (let i = 1; i <= 4; i++) {
        expect(
          (await confirm(plain, { challengeId, code: wrong })).statusCode,
        ).toBe(400);
      }
      expect((await challengeRow(challengeId)).attempts).toBe(4);
      const fifth = await confirm(plain, { challengeId, code: wrong });
      expect(fifth.statusCode).toBe(400);
      expect(await challengeRow(challengeId)).toMatchObject({
        attempts: 5,
        consumed_reason: 'attempts_exhausted',
      });

      const sixth = await confirm(plain, { challengeId, code });
      expect(sixth.statusCode).toBe(429);
      expect(await emailOf(plain.id)).toBe(plain.email);
    });

    it('the 5th entry can still be the right one', async () => {
      const { challengeId, code, address } = await startOtp();
      const wrong = code === '000000' ? '111111' : '000000';
      for (let i = 1; i <= 4; i++)
        await confirm(plain, { challengeId, code: wrong });

      const fifth = await confirm(plain, { challengeId, code });

      expect(fifth.statusCode).toBe(200);
      expect(await emailOf(plain.id)).toBe(address);
    });

    it('expired (last_sent_at + 10 min) → 400, attempts unchanged', async () => {
      const { challengeId, code } = await startOtp();
      await age(challengeId, 10 * 60 + 1);

      const res = await confirm(plain, { challengeId, code });

      expect(res.statusCode).toBe(400);
      expect((await challengeRow(challengeId)).attempts).toBe(0);
    });

    it('race: the address was taken after initiation → 409, consumed as email_conflict, a retry → 409 again', async () => {
      const { challengeId, code, address } = await startOtp();
      // The admin gives the same address to themselves first (passes: no user holds it yet).
      const taken = await app.inject({
        method: 'PATCH',
        url: `/users/${admin.id}`,
        cookies: { access_token: admin.token },
        payload: { email: address },
      });
      expect(taken.statusCode).toBe(200);

      const res = await confirm(plain, { challengeId, code });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('conflict');
      expect(await emailOf(plain.id)).toBe(plain.email);
      // Committed despite the failed UPDATE: that is what the savepoint is for.
      expect((await challengeRow(challengeId)).consumed_reason).toBe(
        'email_conflict',
      );
      expect((await confirm(plain, { challengeId, code })).statusCode).toBe(
        409,
      );
    });

    it('an admin PATCH of the email in between → the old message is dead (409 admin_override)', async () => {
      const { challengeId, code } = await startOtp();
      await app.inject({
        method: 'PATCH',
        url: `/users/${plain.id}`,
        cookies: { access_token: admin.token },
        payload: { email: newAddress() },
      });

      expect((await confirm(plain, { challengeId, code })).statusCode).toBe(
        409,
      );
    });

    it('a blocked user: the access check refuses (401), and blocking already killed the challenge', async () => {
      const { challengeId, code } = await startOtp();
      await app.inject({
        method: 'PATCH',
        url: `/users/${plain.id}`,
        cookies: { access_token: admin.token },
        payload: { status: 'blocked' },
      });

      expect((await confirm(plain, { challengeId, code })).statusCode).toBe(
        401,
      );
      expect((await challengeRow(challengeId)).consumed_reason).toBe(
        'user_inactive',
      );
    });

    it.each([
      [
        'both variants',
        (id: string) => ({
          challengeId: id,
          code: '123456',
          token: `${id}.${'A'.repeat(43)}`,
        }),
      ],
      ['a 5-digit code', (id: string) => ({ challengeId: id, code: '12345' })],
      ['a malformed token', () => ({ token: 'abc.def' })],
      ['nothing', () => ({})],
    ])('%s → 400', async (_, body) => {
      const { challengeId } = await startOtp();

      expect((await confirm(plain, body(challengeId))).statusCode).toBe(400);
    });

    it('someone else’s id → 403, even for an admin', async () => {
      const { challengeId, code } = await startOtp();

      const res = await post(
        admin.token,
        `/users/${plain.id}/email-change/confirm`,
        {
          challengeId,
          code,
        },
      );

      expect(res.statusCode).toBe(403);
      expect(await emailOf(plain.id)).toBe(plain.email);
    });
  });
});
