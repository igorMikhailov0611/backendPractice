import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { auditEmailHash } from '@/modules/auth/audit-email-hash';
import { LoginFailure } from '@/modules/auth/entities/login-failure.entity';

import { User } from '../entities/user.entity';
import type { EraseResult, UserDataEraser } from './user-data-eraser';

/**
 * The auth module's data in the deletion (deletion doc 1.3.5 / 1.6): the failed-login rows of the
 * account's email. They hold `email_hash` + `ip`, and with no FK to users they would otherwise outlive
 * the account: old rows are pruned only when the same (email, IP) pair fails again.
 *
 * 1. read the CURRENT email: the worker runs erasers before the final transaction, so it is still the
 *    original one (the tombstone replaces it only at the end). No row → `succeeded`;
 * 2. `DELETE … WHERE email_hash = HMAC(email)`, every IP. Zero rows is also `succeeded`.
 *
 * Idempotent: a repeat deletes nothing more. After the final transaction the email is the tombstone,
 * so a late repeat would only touch failures for the tombstone address, which is harmless.
 * Lives in the users module (not auth) because AuthModule imports UsersModule: the reverse would be a
 * cycle. It works on auth's table like the deletion already does with `login_challenges`.
 *
 * A database error is thrown, not returned: the worker's `safeErase` turns it into a retry
 * (`eraser_error`). Logs nothing: no count, no hash (doc 1.5).
 */
@Injectable()
export class LoginFailuresEraser implements UserDataEraser {
  readonly name = 'login_failures';
  private readonly key: string;

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(LoginFailure)
    private readonly failures: Repository<LoginFailure>,
    config: ConfigService,
  ) {
    this.key = config.get('AUDIT_EMAIL_HMAC_KEY');
  }

  async erase(userId: string): Promise<EraseResult> {
    const row = await this.users.findOne({
      where: { id: userId },
      select: { id: true, email: true },
    });
    if (!row) {
      return { result: 'succeeded', code: 'no_user' };
    }

    await this.failures.delete({
      emailHash: auditEmailHash(this.key, row.email),
    });
    return { result: 'succeeded', code: 'login_failures_deleted' };
  }
}
