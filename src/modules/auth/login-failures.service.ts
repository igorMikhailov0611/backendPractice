import { createHmac } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';

import { LoginFailure } from './entities/login-failure.entity';

/** Mentor 1.6: "не более 5 неуспешных проверок на пару email и IP за 15 минут". */
export const MAX_LOGIN_FAILURES = 5;
export const LOGIN_FAILURE_WINDOW_MINUTES = 15;

/**
 * Postgres-backed sliding-window limiter for failed logins per (email, IP) (plan A5).
 * Lives in the DB, not in memory, so it survives restarts and is shared by every app instance.
 *
 * Every time comparison uses the DB clock (`now()`), the same clock that fills `created_at`.
 * Mixing it with the app's `new Date()` would shift the window by any clock difference between them.
 */
@Injectable()
export class LoginFailures {
  private readonly key: string;

  constructor(
    @InjectRepository(LoginFailure)
    private readonly failures: Repository<LoginFailure>,
    config: ConfigService,
  ) {
    this.key = config.get('AUDIT_EMAIL_HMAC_KEY');
  }

  /**
   * The irreversible email identifier (mentor 1.5). Also what the audit log will use for
   * unknown emails in step 14. `email` is already normalized by the DTO, so
   * `User@X.com` and `user@x.com` count as the same pair.
   */
  emailHash(email: string): string {
    return createHmac('sha256', this.key).update(email).digest('hex');
  }

  /**
   * True when this (email, IP) already has MAX_LOGIN_FAILURES or more failures in the last
   * LOGIN_FAILURE_WINDOW_MINUTES. Checked BEFORE Argon2, so a blocked pair costs no hashing.
   */
  async isBlocked(email: string, ip: string): Promise<boolean> {
    const emailHash = this.emailHash(email);

    const count = await this.failures
      .createQueryBuilder()
      .where('email_hash = :emailHash AND ip = :ip', { emailHash, ip })
      .andWhere(`created_at > now() - make_interval(mins => :minutes)`, {
        minutes: LOGIN_FAILURE_WINDOW_MINUTES,
      })
      .getCount();

    return count >= MAX_LOGIN_FAILURES;
  }

  /**
   * Records one failed check, then removes this pair's rows that left the window.
   * Rows are not reset on a successful login: the mentor counts failed checks, not
   * "failures since the last success".
   */
  async record(email: string, ip: string): Promise<void> {
    const emailHash = this.emailHash(email);

    await this.failures.insert({ emailHash, ip });
    await this.failures
      .createQueryBuilder()
      .delete()
      .where('email_hash = :emailHash AND ip = :ip', { emailHash, ip })
      .andWhere(`created_at <= now() - make_interval(mins => :minutes)`, {
        minutes: LOGIN_FAILURE_WINDOW_MINUTES,
      })
      .execute();
  }
}
