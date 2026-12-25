import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { ChallengeMethod } from '@/modules/auth/entities/registration-challenge.entity';
import { cooldownSecondsLeft } from '@/modules/auth/login-resend-decision';
import {
  CHALLENGE_TTL_SECONDS,
  RESEND_COOLDOWN_SECONDS,
} from '@/modules/auth/registration.constants';
import { MailDeliveryError } from '@/modules/mail/mail-delivery.error';
import { MailService } from '@/modules/mail/mail.service';

import { DeletionHasher } from '../challenges/deletion-hasher.service';
import type { DeletionChallengeAcceptedDto } from '../dto/deletion.dto';
import {
  DeletionChallenge,
  DeletionConsumedReason,
} from '../entities/deletion-challenge.entity';
import { DeletionJob } from '../entities/deletion-job.entity';
import { User, UserStatus } from '../entities/user.entity';
import {
  consumedDeletionChallengeError,
  cooldown,
  deletionAlreadyAccepted,
  inactiveSession,
  invalidDeletionChallenge,
} from './deletion-errors';

/** A live challenge with its secret and the address to send it to, right after the commit. */
interface IssuedSecret {
  challenge: DeletionChallenge;
  secret: string;
  /** The user's CURRENT normalized email, read under the user lock. */
  to: string;
}

/**
 * Self deletion confirmation: initiate and resend (deletion doc 1.3.1). The controller has already
 * checked access, `active`, CSRF, `users@delete` and `userId === actorUserId` (403 before any lookup).
 *
 * LOCK ORDER, as in every users-module write: `users` row → challenge → job. The user row is also the
 * per-user mutex: on a first initiate there is no challenge row to lock yet.
 *
 * Every decision is COMMITTED before the message is sent: an email cannot be rolled back.
 *
 * Logs carry no identifiers at all (deletion doc 1.5): no user id, challenge id, email or IP. Only the
 * event, the method and a safe reason. `requestId` (added by AppLogger) is enough to correlate.
 */
@Injectable()
export class DeletionChallengeService {
  private readonly logger = new Logger(DeletionChallengeService.name);

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(DeletionChallenge)
    private readonly challenges: Repository<DeletionChallenge>,
    @InjectRepository(DeletionJob)
    private readonly jobs: Repository<DeletionJob>,
    private readonly hasher: DeletionHasher,
    private readonly mail: MailService,
    private readonly config: ConfigService,
  ) {}

  // ─────────────────────────────── initiate (doc 1.3.1) ───────────────────────────────

  async start(userId: string): Promise<DeletionChallengeAcceptedDto> {
    const issued = await this.createLocked(userId);
    this.logger.log(
      `deletion_challenge.created method=${issued.challenge.method}`,
    );
    await this.deliver(issued);
    return accepted(issued.challenge);
  }

  /** Steps 3–5. Every refusal is thrown BEFORE the first write, so the rollback loses nothing. */
  @Transactional()
  private async createLocked(userId: string): Promise<IssuedSecret> {
    const user = await this.lockActiveUser(userId);

    const live = await this.challenges.findOne({
      where: { userId, consumedAt: IsNull() },
      lock: { mode: 'pessimistic_write' },
    });
    // Normally unreachable (a `deleting` user fails the access check), but the job is the source of
    // truth: if one exists, never send a message that could not lead anywhere.
    if (await this.jobs.existsBy({ userId })) {
      this.refused('job_exists', 'initiate');
      throw deletionAlreadyAccepted();
    }

    const now = new Date();
    if (live) {
      const retryAfterSeconds = cooldownSecondsLeft(live.lastSentAt, now);
      if (retryAfterSeconds > 0) {
        this.refused('cooldown', 'initiate');
        throw cooldown(retryAfterSeconds);
      }
      // Saved before the insert: the partial unique index allows one live row per user.
      live.consumedAt = now;
      live.consumedReason = DeletionConsumedReason.Replaced;
      await this.challenges.save(live);
      this.logger.log('deletion_challenge.consumed reason=replaced');
    }

    const method = this.config.get(
      'DELETION_CONFIRMATION_METHOD',
    ) as ChallengeMethod;
    const secret = this.newSecret(method);
    const challenge = await this.challenges.save(
      this.challenges.create({
        userId,
        method,
        secretHash: this.hasher.hmac(secret),
        lastSentAt: now,
      }),
    );
    return { challenge, secret, to: user.email };
  }

  // ─────────────────────────────── resend (doc 1.3.1) ───────────────────────────────

  async resend(
    userId: string,
    challengeId: string,
  ): Promise<DeletionChallengeAcceptedDto> {
    const issued = await this.replaceSecretLocked(userId, challengeId);
    this.logger.log(
      `deletion_challenge.resent method=${issued.challenge.method}`,
    );
    await this.deliver(issued);
    return accepted(issued.challenge);
  }

  /**
   * Resend steps 1–4. An expired TTL is NOT a refusal: resend exists to restart it. Secret,
   * `last_sent_at` and `attempts` change in ONE save, so the old secret stops matching at commit.
   */
  @Transactional()
  private async replaceSecretLocked(
    userId: string,
    challengeId: string,
  ): Promise<IssuedSecret> {
    const user = await this.lockActiveUser(userId);
    // `user_id` in the WHERE: another user's id behaves exactly like an unknown id.
    const challenge = await this.challenges.findOne({
      where: { id: challengeId, userId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!challenge) {
      this.refused('not_found', 'resend');
      throw invalidDeletionChallenge();
    }
    if (challenge.consumedReason) {
      this.refused(challenge.consumedReason, 'resend');
      throw consumedDeletionChallengeError(challenge.consumedReason);
    }
    const now = new Date();
    const retryAfterSeconds = cooldownSecondsLeft(challenge.lastSentAt, now);
    if (retryAfterSeconds > 0) {
      this.refused('cooldown', 'resend');
      throw cooldown(retryAfterSeconds);
    }

    // Same method as at creation: a config change affects only new challenges.
    const secret = this.newSecret(challenge.method);
    challenge.secretHash = this.hasher.hmac(secret);
    challenge.lastSentAt = now;
    challenge.attempts = 0;
    await this.challenges.save(challenge);
    return { challenge, secret, to: user.email };
  }

  // ─────────────────────────────── shared ───────────────────────────────

  /** `SELECT … FOR UPDATE` on the user; a status change since the access check → 401. */
  private async lockActiveUser(userId: string): Promise<User> {
    const user = await this.users.findOne({
      where: { id: userId },
      select: { id: true, email: true, status: true },
      lock: { mode: 'pessimistic_write' },
    });
    if (!user || user.status !== UserStatus.Active) {
      this.refused('user_inactive', 'challenge');
      throw inactiveSession();
    }
    return user;
  }

  private refused(reason: string, stage: string): void {
    this.logger.log(
      `deletion_challenge.refused stage=${stage} reason=${reason}`,
    );
  }

  private newSecret(method: ChallengeMethod): string {
    return method === ChallengeMethod.Otp
      ? this.hasher.generateOtp()
      : this.hasher.generateMagicToken();
  }

  /**
   * After the commit: the secret goes to the CURRENT address. SMTP failure → 503 with what the client
   * needs to continue (never the secret, never the email); the challenge stays live, so the retry goes
   * through resend after the same 60 s pause.
   */
  private async deliver({
    challenge,
    secret,
    to,
  }: IssuedSecret): Promise<void> {
    try {
      if (challenge.method === ChallengeMethod.Otp) {
        await this.mail.sendDeletionOtp(to, secret);
      } else {
        await this.mail.sendDeletionMagicLink(to, `${challenge.id}.${secret}`);
      }
    } catch (error) {
      if (!(error instanceof MailDeliveryError)) {
        throw error;
      }
      this.logger.warn('smtp.failed flow=deletion');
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
  }
}

function accepted(challenge: DeletionChallenge): DeletionChallengeAcceptedDto {
  return {
    confirmationRequired: true,
    method: challenge.method,
    challengeId: challenge.id,
    expiresInSeconds: CHALLENGE_TTL_SECONDS,
    resendAfterSeconds: RESEND_COOLDOWN_SECONDS,
  };
}
