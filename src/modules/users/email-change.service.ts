import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { ConfigService } from '@/core/config/config.service';
import { isUniqueViolation } from '@/core/database/postgres-errors';
import { ApiException } from '@/core/http/api-exception';
import { ChallengeMethod } from '@/modules/auth/entities/registration-challenge.entity';
import { cooldownSecondsLeft } from '@/modules/auth/login-resend-decision';
import {
  CHALLENGE_TTL_SECONDS,
  MAX_OTP_ATTEMPTS,
  RESEND_COOLDOWN_SECONDS,
} from '@/modules/auth/registration.constants';
import { MailDeliveryError } from '@/modules/mail/mail-delivery.error';
import { MailService } from '@/modules/mail/mail.service';

import {
  decideChallenge,
  EMAIL_CHANGE_CONSUMED_STATUS,
} from './challenges/challenge-decision';
import { EmailChangeHasher } from './challenges/email-change-hasher.service';
import type { EmailChangeAcceptedDto } from './dto/email-change.dto';
import {
  EmailChangeChallenge,
  EmailChangeConsumedReason,
} from './entities/email-change-challenge.entity';
import { User, UserStatus } from './entities/user.entity';
import { PROFILE_SELECT } from './user-update.service';
import type { ProfileRow } from './users.service';

/** A fixed identifier: savepoint names are SQL identifiers, never user input. */
const EMAIL_UPDATE_SAVEPOINT = 'email_change_update';

/** The submitted secret of a confirm, whatever body variant it came in. */
export interface SubmittedSecret {
  challengeId: string;
  method: ChallengeMethod;
  secret: string;
}

/** What the locked confirm transaction COMMITTED. Turned into HTTP only after the commit. */
type ConfirmOutcome =
  | { kind: 'confirmed'; row: ProfileRow }
  | { kind: 'email_conflict' }
  | { kind: 'not_found' | 'exhausted' | 'expired' | 'user_inactive' }
  | { kind: 'consumed'; reason: EmailChangeConsumedReason }
  | { kind: 'mismatch'; exhaustedNow: boolean };

/** A live challenge with its secret, right after the commit that stored its hash. */
interface IssuedSecret {
  challenge: EmailChangeChallenge;
  secret: string;
}

/** Not found, another user's, another method, expired, wrong secret: one generic 400. */
const invalidChallenge = () =>
  new ApiException(
    HttpStatus.BAD_REQUEST,
    'bad_request',
    'Invalid or expired confirmation',
  );

/** The access check passed a moment ago, but the status changed before our lock (blocked, deleting). */
const inactiveSession = () =>
  new ApiException(
    HttpStatus.UNAUTHORIZED,
    'invalid_session',
    'Session is not valid',
  );

const emailTaken = () =>
  new ApiException(
    HttpStatus.CONFLICT,
    'conflict',
    'This email is already in use',
  );

/**
 * A consumed challenge → its HTTP answer (update doc 1.3.2 resend step 2, 1.3.3 step 3), through the
 * shared `EMAIL_CHANGE_CONSUMED_STATUS` map: replaced / confirmed / user_inactive → 400,
 * attempts_exhausted → 429, admin_override / email_conflict → 409.
 */
export function consumedChallengeError(
  reason: EmailChangeConsumedReason,
): ApiException {
  switch (EMAIL_CHANGE_CONSUMED_STATUS[reason]) {
    case 429:
      return new ApiException(
        HttpStatus.TOO_MANY_REQUESTS,
        'rate_limit_exceeded',
        'Too many attempts. Start the email change again.',
      );
    case 409:
      return new ApiException(
        HttpStatus.CONFLICT,
        'conflict',
        'This email change can no longer be completed. Reload your profile.',
      );
    case 400:
      return invalidChallenge();
  }
}

/**
 * Self email change (update doc 1.3.2–1.3.3, plan "Endpoints"). The controller has already checked
 * `users@update` and `userId === actorUserId` (Self only, 403 before any lookup).
 *
 * LOCK ORDER, as everywhere in the users module: `users` row → challenge. Initiate, resend, confirm,
 * admin PATCH and (later) deletion all take them in this order, so they queue instead of deadlocking.
 * The user row is also the per-user mutex: on a first initiate there is no challenge row to lock yet.
 *
 * Every DB decision is COMMITTED before the message is sent or an error is thrown:
 * - an email can't be rolled back, so the row it refers to must exist first;
 * - `attempts++`, `attempts_exhausted`, `user_inactive` and `email_conflict` must survive the 4xx.
 */
@Injectable()
export class EmailChangeService {
  private readonly logger = new Logger(EmailChangeService.name);

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(EmailChangeChallenge)
    private readonly challenges: Repository<EmailChangeChallenge>,
    private readonly hasher: EmailChangeHasher,
    private readonly mail: MailService,
    private readonly config: ConfigService,
  ) {}

  // ─────────────────────────────── initiate (doc 1.3.2) ───────────────────────────────

  /** `newEmail` is already normalized by the DTO. */
  async start(
    userId: string,
    newEmail: string,
  ): Promise<EmailChangeAcceptedDto> {
    const issued = await this.createLocked(userId, newEmail);
    this.logger.log(
      `email_change.created userId=${userId} challengeId=${issued.challenge.id} method=${issued.challenge.method}`,
    );
    await this.deliver(issued);
    return accepted(issued.challenge);
  }

  /**
   * Doc 1.3.2 initiate steps 3–5. Every refusal is thrown BEFORE the first write, so letting the
   * exception roll the transaction back loses nothing.
   */
  @Transactional()
  private async createLocked(
    userId: string,
    newEmail: string,
  ): Promise<IssuedSecret> {
    const user = await this.lockUser(userId);
    if (!user || user.status !== UserStatus.Active) {
      throw inactiveSession();
    }

    // The preliminary check improves the answer; it reserves nothing. The unique index on
    // `users.email` decides at confirm (doc "Email uniqueness and races").
    if (newEmail === user.email) {
      throw new ApiException(
        HttpStatus.CONFLICT,
        'conflict',
        'This is already your email',
      );
    }
    if (await this.users.existsBy({ email: newEmail })) {
      this.logger.log(`email_change.conflict userId=${userId} stage=initiate`);
      throw emailTaken();
    }

    const live = await this.challenges.findOne({
      where: { userId, consumedAt: IsNull() },
      lock: { mode: 'pessimistic_write' },
    });
    const now = new Date();
    if (live) {
      const retryAfterSeconds = cooldownSecondsLeft(live.lastSentAt, now);
      if (retryAfterSeconds > 0) {
        throw cooldown(retryAfterSeconds);
      }
      // Saved before the insert: the partial unique index allows one live row per user.
      live.consumedAt = now;
      live.consumedReason = EmailChangeConsumedReason.Replaced;
      await this.challenges.save(live);
      this.logger.log(`email_change.replaced challengeId=${live.id}`);
    }

    const method = this.config.get('EMAIL_CHANGE_METHOD') as ChallengeMethod;
    const secret = this.newSecret(method);
    const challenge = await this.challenges.save(
      this.challenges.create({
        userId,
        newEmail,
        method,
        secretHash: this.hasher.hmac(secret),
        lastSentAt: now,
      }),
    );
    return { challenge, secret };
  }

  // ─────────────────────────────── resend (doc 1.3.2) ───────────────────────────────

  async resend(
    userId: string,
    challengeId: string,
  ): Promise<EmailChangeAcceptedDto> {
    const issued = await this.replaceSecretLocked(userId, challengeId);
    this.logger.log(
      `email_change.resent userId=${userId} challengeId=${challengeId} method=${issued.challenge.method}`,
    );
    await this.deliver(issued);
    return accepted(issued.challenge);
  }

  /**
   * Doc 1.3.2 resend steps 1–4. Like initiate, every refusal comes before the write. An expired
   * TTL is NOT a refusal: resend exists precisely to restart it.
   * Secret, `last_sent_at` and `attempts` change in ONE save: after the commit the old code stops
   * matching at once (doc "Common failures": "After resend, the old secret still fits").
   */
  @Transactional()
  private async replaceSecretLocked(
    userId: string,
    challengeId: string,
  ): Promise<IssuedSecret> {
    const user = await this.lockUser(userId);
    if (!user || user.status !== UserStatus.Active) {
      throw inactiveSession();
    }
    // `user_id` in the WHERE: another user's id behaves exactly like an unknown id.
    const challenge = await this.challenges.findOne({
      where: { id: challengeId, userId },
      lock: { mode: 'pessimistic_write' },
    });
    const refuse = (reason: string) =>
      this.logger.log(
        `email_change.resend_refused userId=${userId} challengeId=${challengeId} reason=${reason}`,
      );

    if (!challenge) {
      refuse('not_found');
      throw invalidChallenge();
    }
    if (challenge.consumedReason) {
      refuse(challenge.consumedReason);
      throw consumedChallengeError(challenge.consumedReason);
    }
    const now = new Date();
    const retryAfterSeconds = cooldownSecondsLeft(challenge.lastSentAt, now);
    if (retryAfterSeconds > 0) {
      refuse('cooldown');
      throw cooldown(retryAfterSeconds);
    }

    // Same method as at creation: a config change affects only new challenges.
    const secret = this.newSecret(challenge.method);
    challenge.secretHash = this.hasher.hmac(secret);
    challenge.lastSentAt = now;
    challenge.attempts = 0;
    await this.challenges.save(challenge);
    return { challenge, secret };
  }

  // ─────────────────────────────── confirm (doc 1.3.3) ───────────────────────────────

  async confirm(
    userId: string,
    submitted: SubmittedSecret,
  ): Promise<ProfileRow> {
    const outcome = await this.confirmLocked(userId, submitted);
    const ids = `userId=${userId} challengeId=${submitted.challengeId} method=${submitted.method}`;

    switch (outcome.kind) {
      case 'confirmed':
        this.logger.log(`email_change.confirmed ${ids}`);
        return outcome.row;
      case 'email_conflict':
        this.logger.log(`email_change.conflict ${ids} stage=confirm`);
        throw emailTaken();
      case 'user_inactive':
        this.logger.log(`email_change.user_inactive ${ids}`);
        throw inactiveSession();
      case 'mismatch':
        this.logger.log(
          `email_change.wrong_code ${ids} exhausted=${outcome.exhaustedNow}`,
        );
        throw invalidChallenge();
      case 'expired':
        this.logger.log(`email_change.expired ${ids}`);
        throw invalidChallenge();
      case 'exhausted':
        this.logger.log(`email_change.refused ${ids} reason=exhausted`);
        throw consumedChallengeError(
          EmailChangeConsumedReason.AttemptsExhausted,
        );
      case 'consumed':
        this.logger.log(`email_change.refused ${ids} reason=${outcome.reason}`);
        throw consumedChallengeError(outcome.reason);
      case 'not_found':
        this.logger.log(`email_change.refused ${ids} reason=not_found`);
        throw invalidChallenge();
    }
  }

  /**
   * Doc 1.3.3 steps 2–10 in one transaction that always COMMITS what it decided.
   * The lock queues parallel guesses: N requests can't all read `attempts = 0`.
   */
  @Transactional()
  private async confirmLocked(
    userId: string,
    submitted: SubmittedSecret,
  ): Promise<ConfirmOutcome> {
    const user = await this.lockUser(userId);
    const challenge = await this.challenges.findOne({
      where: { id: submitted.challengeId, userId },
      lock: { mode: 'pessimistic_write' },
    });
    const now = new Date();

    const decision = decideChallenge({
      challenge,
      actorUserId: userId,
      submittedMethod: submitted.method,
      userStatus: user?.status ?? null,
      // One HMAC whenever a row exists: cheap, and constant-time inside `matches`.
      secretMatches:
        challenge !== null &&
        this.hasher.matches(submitted.secret, challenge.secretHash),
      now,
    });

    switch (decision.kind) {
      case 'user_inactive':
        // Step 5: the status changed after the access check (blocked / deletion started).
        await this.consume(
          challenge!,
          EmailChangeConsumedReason.UserInactive,
          now,
        );
        return { kind: 'user_inactive' };

      case 'mismatch':
        // Step 7: an OTP counts; the 5th entry is still checked, the 5th WRONG one ends it.
        // A magic link has no counter: 32 random bytes can't be guessed anyway.
        if (challenge!.method === ChallengeMethod.Otp) {
          challenge!.attempts += 1;
          if (challenge!.attempts >= MAX_OTP_ATTEMPTS) {
            challenge!.consumedAt = now;
            challenge!.consumedReason =
              EmailChangeConsumedReason.AttemptsExhausted;
          }
          await this.challenges.save(challenge!);
        }
        return { kind: 'mismatch', exhaustedNow: decision.exhaustsNow };

      case 'match':
        return this.applyNewEmail(userId, challenge!, now);

      default:
        // not_found, exhausted, consumed, expired: nothing to write (expiry never touches attempts).
        return decision;
    }
  }

  /**
   * Steps 8–10. The UPDATE runs in a SAVEPOINT: if the unique index rejects it (someone took the
   * address after initiation), only that statement is undone, and the SAME transaction still
   * records `email_conflict` and commits. Without the savepoint Postgres would refuse every later
   * statement ("current transaction is aborted"), and each retry would conflict again forever.
   */
  private async applyNewEmail(
    userId: string,
    challenge: EmailChangeChallenge,
    now: Date,
  ): Promise<ConfirmOutcome> {
    try {
      await this.writeEmailInSavepoint(userId, challenge.newEmail);
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error; // a real failure: roll everything back, the code stays usable (doc: 503)
      }
      await this.consume(
        challenge,
        EmailChangeConsumedReason.EmailConflict,
        now,
      );
      return { kind: 'email_conflict' };
    }

    await this.consume(challenge, EmailChangeConsumedReason.Confirmed, now);
    const row = await this.users.findOne({
      where: { id: userId },
      select: PROFILE_SELECT,
    });
    // Same transaction, the row is locked by us: it cannot be gone.
    return { kind: 'confirmed', row: row! };
  }

  /**
   * The email UPDATE inside an explicit SAVEPOINT on the CURRENT transaction's connection.
   *
   * Written by hand on purpose: typeorm-transactional 0.5 implements `Propagation.NESTED` exactly like
   * `REQUIRES_NEW` (`dataSource.transaction()` = a second connection, no savepoint). That second
   * connection would wait for the `users` row lock this very request holds: a self-deadlock.
   * `Repository.query()` goes through the patched `manager`, so these statements run on our connection.
   */
  private async writeEmailInSavepoint(
    userId: string,
    email: string,
  ): Promise<void> {
    await this.users.query(`SAVEPOINT ${EMAIL_UPDATE_SAVEPOINT}`);
    try {
      // `update()` also bumps `updated_at` (@UpdateDateColumn).
      await this.users.update({ id: userId }, { email });
    } catch (error) {
      // Undo only the failed statement; the transaction is usable again for `email_conflict`.
      await this.users.query(`ROLLBACK TO SAVEPOINT ${EMAIL_UPDATE_SAVEPOINT}`);
      throw error;
    }
    await this.users.query(`RELEASE SAVEPOINT ${EMAIL_UPDATE_SAVEPOINT}`);
  }

  // ─────────────────────────────── shared ───────────────────────────────

  /** `SELECT … FOR UPDATE` on the user: the first lock of every users-module write. */
  private lockUser(userId: string): Promise<User | null> {
    return this.users.findOne({
      where: { id: userId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  /** `consumed_at` and `consumed_reason` together (CHK_email_change_challenges_consumed_pair). */
  private async consume(
    challenge: EmailChangeChallenge,
    reason: EmailChangeConsumedReason,
    now: Date,
  ): Promise<void> {
    challenge.consumedAt = now;
    challenge.consumedReason = reason;
    await this.challenges.save(challenge);
  }

  private newSecret(method: ChallengeMethod): string {
    return method === ChallengeMethod.Otp
      ? this.hasher.generateOtp()
      : this.hasher.generateMagicToken();
  }

  /**
   * After the commit: the secret goes ONLY to `new_email`. SMTP failure → 503 with what the client
   * needs to continue (`challengeId`, `method`, when to retry), never the secret. The challenge
   * stays live with its `last_sent_at`, so the retry goes through resend after the same 60 s pause.
   */
  private async deliver({ challenge, secret }: IssuedSecret): Promise<void> {
    try {
      if (challenge.method === ChallengeMethod.Otp) {
        await this.mail.sendEmailChangeOtp(challenge.newEmail, secret);
      } else {
        await this.mail.sendEmailChangeMagicLink(
          challenge.newEmail,
          `${challenge.id}.${secret}`,
        );
      }
    } catch (error) {
      if (!(error instanceof MailDeliveryError)) {
        throw error;
      }
      this.logger.warn(
        `smtp.failed flow=email_change challengeId=${challenge.id}`,
      );
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'service_unavailable',
        'Email service is unavailable',
        {
          extra: {
            confirmationRequired: true,
            method: challenge.method,
            challengeId: challenge.id,
          },
          retryAfterSeconds: RESEND_COOLDOWN_SECONDS,
        },
      );
    }
    this.logger.log(`email_change.sent challengeId=${challenge.id}`);
  }
}

function accepted(challenge: EmailChangeChallenge): EmailChangeAcceptedDto {
  return {
    confirmationRequired: true,
    method: challenge.method,
    challengeId: challenge.id,
    expiresInSeconds: CHALLENGE_TTL_SECONDS,
    resendAfterSeconds: RESEND_COOLDOWN_SECONDS,
  };
}

function cooldown(retryAfterSeconds: number): ApiException {
  return new ApiException(
    HttpStatus.TOO_MANY_REQUESTS,
    'rate_limit_exceeded',
    'A message was sent recently. Try again later.',
    { retryAfterSeconds },
  );
}
