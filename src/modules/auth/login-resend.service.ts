import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { ApiException } from '@/core/http/api-exception';
import { MailDeliveryError } from '@/modules/mail/mail-delivery.error';
import { MailService } from '@/modules/mail/mail.service';
import { UsersService } from '@/modules/users/users.service';

import { ChallengeSecrets } from './challenge-secrets.service';
import { ConfirmationRequiredDto } from './dto/confirmation-required.dto';
import { ResendLoginDto } from './dto/resend-login.dto';
import { LoginChallenge } from './entities/login-challenge.entity';
import { ChallengeMethod } from './entities/registration-challenge.entity';
import { decideLoginResend } from './login-resend-decision';
import {
  CHALLENGE_TTL_SECONDS,
  RESEND_COOLDOWN_SECONDS,
} from './registration.constants';

/** Not found / inactive user / confirmed / replaced: one generic 400, nothing to tell them apart. */
const nothingToResend = () =>
  new ApiException(
    HttpStatus.BAD_REQUEST,
    'bad_request',
    'This login attempt can not be resent. Log in again.',
  );

/** Result of the locked transaction. Thrown as HTTP errors only after commit. */
type ResendOutcome =
  | { kind: 'not_found' | 'user_inactive' | 'consumed' | 'exhausted' }
  | { kind: 'cooldown'; retryAfterSeconds: number }
  | { kind: 'sent'; challenge: LoginChallenge; secret: string; email: string };

/**
 * `POST /auth/login/resend` (mentor's auth doc §1.3.2 "Логика resend", plan B "Resend").
 * Replaces the secret of an existing attempt in place (same `attemptId`, same method) and emails it.
 */
@Injectable()
export class LoginResendService {
  private readonly logger = new Logger(LoginResendService.name);

  constructor(
    private readonly users: UsersService,
    @InjectRepository(LoginChallenge)
    private readonly challenges: Repository<LoginChallenge>,
    private readonly secrets: ChallengeSecrets,
    private readonly mail: MailService,
  ) {}

  async resend(dto: ResendLoginDto): Promise<ConfirmationRequiredDto> {
    const outcome = await this.replaceSecretLocked(dto.attemptId);
    const ids = `attemptId=${dto.attemptId}`;

    switch (outcome.kind) {
      case 'sent':
        break;
      case 'cooldown':
        this.logger.log(`login_challenge.resend_cooldown ${ids}`);
        throw new ApiException(
          HttpStatus.TOO_MANY_REQUESTS,
          'rate_limit_exceeded',
          'A login email was sent recently. Try again later.',
          { retryAfterSeconds: outcome.retryAfterSeconds },
        );
      case 'exhausted':
        this.logger.log(
          `login_challenge.resend_refused reason=exhausted ${ids}`,
        );
        throw new ApiException(
          HttpStatus.TOO_MANY_REQUESTS,
          'rate_limit_exceeded',
          'Too many attempts. Log in again.',
        );
      default:
        this.logger.log(
          `login_challenge.resend_refused reason=${outcome.kind} ${ids}`,
        );
        throw nothingToResend();
    }

    const { challenge, secret, email } = outcome;
    // Committed already: from here on the OLD secret no longer matches, whatever SMTP does.
    this.logger.log(
      `login_challenge.resent userId=${challenge.userId} ${ids} method=${challenge.method}`,
    );
    await this.deliver(email, challenge, secret);

    return {
      confirmationRequired: true,
      method: challenge.method,
      attemptId: challenge.id,
      expiresInSeconds: CHALLENGE_TTL_SECONDS,
      resendAfterSeconds: RESEND_COOLDOWN_SECONDS,
    };
  }

  /**
   * Same shape as confirm: peek `user_id` without a lock, then lock `users` → `login_challenges`
   * (the order login and confirm use, so no deadlock), re-read and decide.
   * The lock serialises parallel resends: only one of them passes the cooldown check.
   */
  @Transactional()
  private async replaceSecretLocked(attemptId: string): Promise<ResendOutcome> {
    const peek = await this.challenges.findOne({
      where: { id: attemptId },
      select: { id: true, userId: true },
    });
    if (!peek) {
      return { kind: 'not_found' };
    }

    const user = await this.users.lockById(peek.userId);
    const challenge = await this.challenges.findOne({
      where: { id: attemptId },
      lock: { mode: 'pessimistic_write' },
    });
    const now = new Date();

    const decision = decideLoginResend({
      challenge,
      userStatus: user?.status ?? null,
      now,
    });
    if (decision.kind !== 'send') {
      return decision;
    }
    // `send` is only decided for an existing attempt of an existing, active user.
    const live = challenge!;

    // Same method as before (mentor: "способ попытки не меняется"), never the current config value.
    const secret =
      live.method === ChallengeMethod.Otp
        ? this.secrets.generateOtp()
        : this.secrets.generateMagicToken();
    live.secretHash = this.secrets.hmac(secret);
    live.lastSentAt = now; // restarts both the 10-min TTL and the 60-s cooldown
    live.attempts = 0;
    await this.challenges.save(live);

    return { kind: 'sent', challenge: live, secret, email: user!.email };
  }

  /**
   * SMTP failure → 503 (mentor 1.3.2 resend step 5). Unlike login's 503 there is no `attemptId` in
   * the body: the client already has it. The new hash stays; `Retry-After` says when resend works again.
   */
  private async deliver(
    email: string,
    challenge: LoginChallenge,
    secret: string,
  ): Promise<void> {
    try {
      if (challenge.method === ChallengeMethod.Otp) {
        await this.mail.sendLoginOtp(email, secret);
      } else {
        await this.mail.sendLoginMagicLink(email, `${challenge.id}.${secret}`);
      }
    } catch (error) {
      if (!(error instanceof MailDeliveryError)) {
        throw error;
      }
      this.logger.warn(
        `smtp.failed flow=login_resend attemptId=${challenge.id}`,
      );
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'service_unavailable',
        'Email service is unavailable',
        { retryAfterSeconds: RESEND_COOLDOWN_SECONDS },
      );
    }

    this.logger.log(`login_challenge.sent attemptId=${challenge.id}`);
  }
}
