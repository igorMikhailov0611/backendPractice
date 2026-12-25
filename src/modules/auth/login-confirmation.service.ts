import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { ApiException } from '@/core/http/api-exception';
import type { UserStatus } from '@/modules/users/entities/user.entity';
import { UsersService } from '@/modules/users/users.service';

import { ChallengeSecrets } from './challenge-secrets.service';
import { ConfirmLoginDto } from './dto/confirm-login.dto';
import {
  LoginChallenge,
  LoginChallengeConsumedReason,
} from './entities/login-challenge.entity';
import { ChallengeMethod } from './entities/registration-challenge.entity';
import {
  decideLoginConfirmation,
  LoginConfirmationOutcome,
} from './login-confirmation-decision';
import { invalidCredentials } from './login.service';
import { userIdField } from './log-user-id';
import { MAX_OTP_ATTEMPTS } from './registration.constants';
import { TokenPair, TokenService } from './token.service';

/** Every confirm failure except exhaustion and an inactive user: one generic 400 (mentor 1.3.2 step 2). */
const invalidConfirmation = () =>
  new ApiException(
    HttpStatus.BAD_REQUEST,
    'bad_request',
    'Invalid or expired confirmation code',
  );

/** 5 wrong codes. Final for this attempt: a new login (with the password) is required. */
const attemptsExhausted = () =>
  new ApiException(
    HttpStatus.TOO_MANY_REQUESTS,
    'rate_limit_exceeded',
    'Too many attempts. Log in again.',
  );

/** The submitted secret, whatever form it came in. */
interface SubmittedSecret {
  attemptId: string;
  method: ChallengeMethod;
  secret: string;
}

type ConfirmOutcome =
  | {
      kind: Exclude<LoginConfirmationOutcome, 'match'>;
      userId?: string;
      /** Read under the lock; only for the audit line (deletion doc 1.5). */
      userStatus?: UserStatus | null;
    }
  | { kind: 'match'; userId: string; tokens: TokenPair };

/**
 * `POST /auth/login/confirm` (mentor's auth doc §1.3.2, plan B "Confirm").
 * The email step of a login: the right code / link → a JWT pair.
 */
@Injectable()
export class LoginConfirmationService {
  private readonly logger = new Logger(LoginConfirmationService.name);

  constructor(
    private readonly users: UsersService,
    @InjectRepository(LoginChallenge)
    private readonly challenges: Repository<LoginChallenge>,
    private readonly secrets: ChallengeSecrets,
    private readonly tokens: TokenService,
  ) {}

  /**
   * The DB work is COMMITTED in `confirmLocked` before any 4xx is thrown: `attempts++`,
   * `attempts_exhausted` and `user_inactive` must not be rolled back by the error.
   * The returned pair belongs to an attempt that is already `confirmed` in the DB.
   */
  async confirm(dto: ConfirmLoginDto): Promise<TokenPair> {
    const submitted = toSubmittedSecret(dto);
    const outcome = await this.confirmLocked(submitted);
    // A `deleting`/`deleted` user's id is dropped (deletion doc 1.5): e.g. an attempt the deletion
    // consumed, confirmed afterwards. Unknown owner → `userId=-`, as before.
    const who =
      outcome.userId === undefined
        ? 'userId=- '
        : userIdField(
            outcome.userId,
            outcome.kind === 'match' ? null : outcome.userStatus,
          );
    const ids = `attemptId=${submitted.attemptId} ${who}method=${submitted.method}`;

    switch (outcome.kind) {
      case 'match':
        this.logger.log(`login_challenge.confirmed ${ids}`);
        this.logger.log(
          `login.succeeded userId=${outcome.userId} method=${submitted.method}`,
        );
        return outcome.tokens;
      case 'exhausted':
        this.logger.log(`login_challenge.exhausted ${ids}`);
        throw attemptsExhausted();
      case 'user_inactive':
        this.logger.log(`login_challenge.user_inactive ${ids}`);
        throw invalidCredentials();
      default:
        this.logger.log(`login_challenge.${outcome.kind} ${ids}`);
        throw invalidConfirmation();
    }
  }

  /**
   * Mentor 1.3.2 step 1: read `user_id` WITHOUT a lock and without deciding anything, then lock
   * `users` → `login_challenges` (the same order as login and resend, so no deadlock), and re-read.
   * The lock makes N parallel guesses queue up: they can't all read `attempts = 0`.
   */
  @Transactional()
  private async confirmLocked(
    submitted: SubmittedSecret,
  ): Promise<ConfirmOutcome> {
    // The method is part of the lookup: an OTP attempt can't be confirmed with a link token and vice versa.
    const peek = await this.challenges.findOne({
      where: { id: submitted.attemptId, method: submitted.method },
      select: { id: true, userId: true },
    });
    if (!peek) {
      return { kind: 'not_found' };
    }
    const { userId } = peek;

    const user = await this.users.lockById(userId);
    const challenge = await this.challenges.findOne({
      where: { id: submitted.attemptId },
      lock: { mode: 'pessimistic_write' },
    });
    const now = new Date();

    const kind = decideLoginConfirmation({
      challenge,
      userStatus: user?.status ?? null,
      // Always computed when a row exists, whatever the other checks say. It's cheap (one HMAC).
      secretMatches:
        challenge !== null &&
        this.secrets.matches(submitted.secret, challenge.secretHash),
      now,
    });

    if (kind === 'user_inactive' && challenge) {
      this.consume(challenge, LoginChallengeConsumedReason.UserInactive, now);
      await this.challenges.save(challenge);
    }

    if (
      kind === 'mismatch' &&
      challenge &&
      challenge.method === ChallengeMethod.Otp
    ) {
      // The 5th input is still checked; the 5th WRONG one ends the attempt (mentor 1.3.2 step 6).
      challenge.attempts += 1;
      if (challenge.attempts >= MAX_OTP_ATTEMPTS) {
        this.consume(
          challenge,
          LoginChallengeConsumedReason.AttemptsExhausted,
          now,
        );
      }
      await this.challenges.save(challenge);
    }

    if (kind === 'match' && challenge) {
      // Signed BEFORE the attempt is marked `confirmed`, and inside the transaction: a signing
      // failure throws 503 here, the transaction rolls back, and the same code can be retried.
      const tokens = await this.tokens.signPair(userId);
      this.consume(challenge, LoginChallengeConsumedReason.Confirmed, now);
      await this.challenges.save(challenge);
      return { kind, userId, tokens };
    }

    return {
      kind: kind === 'match' ? 'not_found' : kind,
      userId,
      userStatus: user?.status ?? null,
    };
  }

  /** `consumed_at` and `consumed_reason` are always set together (CHK_login_challenges_consumed_pair). */
  private consume(
    challenge: LoginChallenge,
    reason: LoginChallengeConsumedReason,
    now: Date,
  ): void {
    challenge.consumedAt = now;
    challenge.consumedReason = reason;
  }
}

/** The DTO guarantees exactly one form; a token is `attemptId.secret` with a validated shape. */
function toSubmittedSecret(dto: ConfirmLoginDto): SubmittedSecret {
  if (dto.token !== undefined) {
    const [attemptId, secret] = dto.token.split('.');
    return {
      attemptId: attemptId.toLowerCase(),
      method: ChallengeMethod.MagicLink,
      secret,
    };
  }
  return {
    attemptId: dto.attemptId!,
    method: ChallengeMethod.Otp,
    secret: dto.code!,
  };
}
