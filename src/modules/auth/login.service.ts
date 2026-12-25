import { randomBytes } from 'node:crypto';

import { HttpStatus, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { MailDeliveryError } from '@/modules/mail/mail-delivery.error';
import { MailService } from '@/modules/mail/mail.service';
import {
  isUnderDeletion,
  User,
  UserStatus,
} from '@/modules/users/entities/user.entity';
import { UsersService } from '@/modules/users/users.service';

import { ChallengeSecrets } from './challenge-secrets.service';
import { ConfirmationRequiredDto } from './dto/confirmation-required.dto';
import { LoginDto } from './dto/login.dto';
import {
  LoginChallenge,
  LoginChallengeConsumedReason,
} from './entities/login-challenge.entity';
import { ChallengeMethod } from './entities/registration-challenge.entity';
import { decideNewAttempt } from './login-attempt-decision';
import { LoginFailures } from './login-failures.service';
import { userIdField } from './log-user-id';
import { PasswordHasher } from './password-hasher.service';
import {
  CHALLENGE_TTL_SECONDS,
  RESEND_COOLDOWN_SECONDS,
} from './registration.constants';
import { TokenPair, TokenService } from './token.service';

/**
 * One error for an unknown email, a wrong password and any non-active status (mentor 1.3.1),
 * so the response never tells an attacker which emails are registered.
 */
export const invalidCredentials = () =>
  new ApiException(
    HttpStatus.UNAUTHORIZED,
    'invalid_credentials',
    'Invalid email or password',
  );

/** Confirmation OFF → a JWT pair (204 + cookies). Confirmation ON → an email step (202, no cookies). */
export type LoginResult =
  | { kind: 'session'; tokens: TokenPair }
  | { kind: 'confirmation_required'; body: ConfirmationRequiredDto };

/**
 * Outcome of the password step. The HTTP answer is the same 401 for every failure; the `reason`
 * exists only for the audit log (mentor 1.5), so attacks can be investigated later.
 */
export type CredentialCheck =
  | { ok: true; user: User }
  | { ok: false; reason: 'unknown_email' }
  | { ok: false; reason: 'wrong_password' | 'user_inactive'; user: User };

/** Result of the locked transaction. Thrown as HTTP errors only after commit. */
type AttemptOutcome =
  // `status` is the one read under the lock (null: the row is gone), for the audit line only.
  | { kind: 'user_inactive'; status: UserStatus | null }
  | { kind: 'cooldown'; retryAfterSeconds: number }
  | { kind: 'created'; challenge: LoginChallenge; secret: string };

/**
 * `POST /auth/login` (mentor's authentication_requirements.md §1.3.1, plan B "Login").
 * Valid credentials → a JWT pair, or (confirmation ON) a new login challenge + email.
 */
@Injectable()
export class LoginService implements OnModuleInit {
  private readonly logger = new Logger(LoginService.name);

  /**
   * Hash of a random value nobody knows. An unknown email is checked against it, so that
   * path runs Argon2 too and takes as long as a wrong password (no timing leak).
   */
  private dummyHash: string;

  constructor(
    private readonly users: UsersService,
    private readonly hasher: PasswordHasher,
    private readonly tokens: TokenService,
    private readonly config: ConfigService,
    private readonly failures: LoginFailures,
    @InjectRepository(LoginChallenge)
    private readonly challenges: Repository<LoginChallenge>,
    private readonly secrets: ChallengeSecrets,
    private readonly mail: MailService,
  ) {}

  /**
   * Computed at startup with the real hasher, so its Argon2 parameters (and so its verify time)
   * always match real password hashes. A hard-coded hash string could drift from them.
   */
  async onModuleInit(): Promise<void> {
    this.dummyHash = await this.hasher.hash(
      randomBytes(32).toString('base64url'),
    );
  }

  /**
   * Order matters (plan B "Login" step 2): the (email, IP) limit runs before Argon2, so a
   * blocked pair costs no hashing and gets 429 whether or not the password is right.
   */
  async login(dto: LoginDto, ip: string): Promise<LoginResult> {
    if (await this.failures.isBlocked(dto.email, ip)) {
      // The user may not exist, so the irreversible email id, never the email (mentor 1.5).
      // Not even that for an account under deletion (deletion doc 1.5), like `login.failed`.
      const hash = (await this.hidesEmailHash(dto.email))
        ? ''
        : ` emailHash=${this.failures.emailHash(dto.email)}`;
      this.logger.warn(`login.rate_limited limiter=email_ip${hash}`);
      throw new ApiException(
        HttpStatus.TOO_MANY_REQUESTS,
        'rate_limit_exceeded',
        'Too many failed login attempts. Try again later.',
      );
    }

    const check = await this.checkCredentials(dto.email, dto.password);
    if (!check.ok) {
      await this.failures.record(dto.email, ip);
      this.logFailedLogin(dto.email, check);
      throw invalidCredentials();
    }
    const { user } = check;

    if (this.confirmationEnabled()) {
      return {
        kind: 'confirmation_required',
        body: await this.startEmailStep(user),
      };
    }

    const tokens = await this.tokens.signPair(user.id);
    this.logger.log(`login.succeeded userId=${user.id} method=password`);
    return { kind: 'session', tokens };
  }

  /**
   * One `login.failed` audit line per failed password step (mentor 1.5, plan A8).
   * Allowed: event, reason, userId, emailHash, status. NEVER the email, the password or its hash.
   * For a `deleting`/`deleted` account only event, reason and status (deletion doc 1.5): its id
   * and its email hash would link the line to the person being erased.
   * The request id is appended by AppLogger.
   */
  private logFailedLogin(
    email: string,
    check: Extract<CredentialCheck, { ok: false }>,
  ): void {
    if (check.reason === 'unknown_email') {
      this.logger.warn(
        `login.failed reason=unknown_email emailHash=${this.failures.emailHash(
          email,
        )}`,
      );
    } else {
      // Under deletion: no userId, no emailHash (deletion doc 1.5); `status=` still says why.
      const who = isUnderDeletion(check.user.status)
        ? ''
        : `userId=${check.user.id} emailHash=${this.failures.emailHash(email)} `;
      this.logger.warn(
        `login.failed reason=${check.reason} ${who}status=${check.user.status}`,
      );
    }
  }

  /**
   * Whether the `login.rate_limited` line must leave out the email hash: the email belongs to an
   * account under deletion. One indexed lookup, only on this already-refused path (no Argon2, and
   * the 429 does not depend on it). If the lookup fails, the hash is left out: privacy first.
   */
  private hidesEmailHash(email: string): Promise<boolean> {
    return this.users.findByEmail(email).then(
      (user) => isUnderDeletion(user?.status),
      () => true,
    );
  }

  /**
   * Plan B "Login" step 5. The DB work is committed in `createAttemptLocked` BEFORE anything is
   * thrown or sent: the `replaced` mark must survive, and an email can't be rolled back.
   */
  private async startEmailStep(user: User): Promise<ConfirmationRequiredDto> {
    const outcome = await this.createAttemptLocked(user.id);

    if (outcome.kind === 'user_inactive') {
      // The status changed between the password check and the lock. Same 401 as any other failure.
      // The status that counts is the LOCKED one: e.g. a deletion accepted in between.
      this.logger.log(
        `login.failed reason=user_inactive ${userIdField(user.id, outcome.status)}status=${outcome.status ?? '-'}`,
      );
      throw invalidCredentials();
    }

    if (outcome.kind === 'cooldown') {
      this.logger.log(`login_challenge.cooldown userId=${user.id}`);
      throw new ApiException(
        HttpStatus.TOO_MANY_REQUESTS,
        'rate_limit_exceeded',
        'A login email was sent recently. Try again later.',
        { retryAfterSeconds: outcome.retryAfterSeconds },
      );
    }

    const { challenge, secret } = outcome;
    this.logger.log(
      `login_challenge.created userId=${user.id} attemptId=${challenge.id} method=${challenge.method}`,
    );

    await this.deliver(user, challenge, secret);

    return {
      confirmationRequired: true,
      method: challenge.method,
      attemptId: challenge.id,
      expiresInSeconds: CHALLENGE_TTL_SECONDS,
      resendAfterSeconds: RESEND_COOLDOWN_SECONDS,
    };
  }

  /**
   * Lock order is fixed: `users` row first, then the live challenge. Confirm and resend (steps 12–13)
   * use the same order, so two requests can never wait on each other in a circle (deadlock).
   * The `users` lock is the mutex: on a first login there is no challenge row to lock yet.
   */
  @Transactional()
  private async createAttemptLocked(userId: string): Promise<AttemptOutcome> {
    const user = await this.users.lockById(userId);
    const live = user
      ? await this.challenges.findOne({
          where: { userId, consumedAt: IsNull() },
          lock: { mode: 'pessimistic_write' },
        })
      : null;
    const now = new Date();

    const decision = decideNewAttempt({
      userStatus: user?.status ?? null,
      live,
      now,
    });
    if (decision.kind === 'user_inactive') {
      return { kind: 'user_inactive', status: user?.status ?? null };
    }
    if (decision.kind !== 'create') {
      return decision;
    }

    // Must be saved before the insert: the partial unique index allows one live row per user.
    if (live) {
      live.consumedAt = now;
      live.consumedReason = LoginChallengeConsumedReason.Replaced;
      await this.challenges.save(live);
      this.logger.log(`login_challenge.replaced attemptId=${live.id}`);
    }

    const method = this.confirmationMethod();
    const secret =
      method === ChallengeMethod.Otp
        ? this.secrets.generateOtp()
        : this.secrets.generateMagicToken();

    const challenge = await this.challenges.save(
      this.challenges.create({
        userId,
        method,
        secretHash: this.secrets.hmac(secret),
        lastSentAt: now,
      }),
    );

    return { kind: 'created', challenge, secret };
  }

  /**
   * SMTP failure (mentor 1.3.1): the attempt is KEPT with its `last_sent_at`, and the 503 carries
   * what the client needs to continue: `attemptId` (for resend) and when to retry. Never the secret.
   * Unlike registration there is no `last_sent_at = NULL` reset: the cooldown still applies.
   */
  private async deliver(
    user: User,
    challenge: LoginChallenge,
    secret: string,
  ): Promise<void> {
    try {
      if (challenge.method === ChallengeMethod.Otp) {
        await this.mail.sendLoginOtp(user.email, secret);
      } else {
        // attemptId.secret: confirm finds the row by id, then compares HMAC(secret) (plan, "Where login differs").
        await this.mail.sendLoginMagicLink(
          user.email,
          `${challenge.id}.${secret}`,
        );
      }
    } catch (error) {
      if (!(error instanceof MailDeliveryError)) {
        throw error;
      }

      this.logger.warn(
        `smtp.failed flow=login userId=${user.id} attemptId=${challenge.id}`,
      );
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'service_unavailable',
        'Email service is unavailable',
        {
          extra: {
            confirmationRequired: true,
            method: challenge.method,
            attemptId: challenge.id,
          },
          retryAfterSeconds: RESEND_COOLDOWN_SECONDS,
        },
      );
    }

    this.logger.log(`login_challenge.sent attemptId=${challenge.id}`);
  }

  /** Read per request (plan A3), so flipping the flag affects only new logins. */
  private confirmationEnabled(): boolean {
    return (
      String(this.config.get('LOGIN_EMAIL_CONFIRMATION_ENABLED')) === 'true'
    );
  }

  /** Joi allows only 'otp' | 'magic_link' (default 'otp'), the same values as the enum. */
  private confirmationMethod(): ChallengeMethod {
    return this.config.get(
      'LOGIN_EMAIL_CONFIRMATION_METHOD',
    ) as ChallengeMethod;
  }

  /**
   * `ok: true` only if the email exists, the password matches AND the user is active.
   * Every `ok: false` becomes the same 401; the reason is for the log only.
   *
   * Every call must run exactly one Argon2 verify, whatever the outcome, so all
   * failures take the same time.
   */
  private async checkCredentials(
    email: string,
    password: string,
  ): Promise<CredentialCheck> {
    const user = await this.users.findByEmail(email);

    if (!user) {
      await this.hasher.verify(this.dummyHash, password);
      return { ok: false, reason: 'unknown_email' };
    }
    if (user.passwordHash === null) {
      // An anonymized row (deletion doc 1.3.6) has no hash. Still one Argon2 run, so this path takes
      // as long as every other failure. Its email is a tombstone, so this is near-unreachable anyway.
      await this.hasher.verify(this.dummyHash, password);
      return { ok: false, reason: 'user_inactive', user };
    }
    if (!(await this.hasher.verify(user.passwordHash, password))) {
      return { ok: false, reason: 'wrong_password', user };
    }
    if (user.status !== UserStatus.Active) {
      return { ok: false, reason: 'user_inactive', user };
    }
    return { ok: true, user };
  }
}
