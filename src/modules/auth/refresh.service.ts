import { HttpStatus, Injectable, Logger } from '@nestjs/common';

import { ApiException } from '@/core/http/api-exception';
import { UserStatus } from '@/modules/users/entities/user.entity';
import { UsersService } from '@/modules/users/users.service';

import {
  TokenPair,
  TokenRejectedError,
  TokenRejectionCategory,
  TokenService,
} from './token.service';

/** Every reason a refresh can be refused. Logged, never sent to the client. */
export type RefreshRejectionCategory =
  | 'missing'
  | TokenRejectionCategory
  | 'user_inactive';

/**
 * `POST /auth/refresh` (mentor's auth doc §1.1 "Сроки", plan B "Refresh").
 *
 * Stateless rotation: nothing is stored or revoked. The DB read of the user's status is what
 * stops a blocked/deleted user from extending their session with a still-valid refresh token.
 * The old refresh token stays valid until its own `exp` — a documented limitation of the
 * stateless contract (reuse detection is out of scope).
 */
@Injectable()
export class RefreshService {
  private readonly logger = new Logger(RefreshService.name);

  constructor(
    private readonly tokens: TokenService,
    private readonly users: UsersService,
  ) {}

  /**
   * Returns a fresh pair for the owner of `refreshToken`, or ends the request with
   * `this.reject(requestId, category)` → 401 invalid_session.
   *
   * Contract:
   * - `refreshToken` is the raw `refresh_token` cookie value, possibly undefined/empty;
   * - `this.tokens.verify(token, 'refresh')` returns the user id or throws `TokenRejectedError`
   *   (an ACCESS token is rejected here with category `token_use`, different key + claim);
   * - `this.users.findStatusById(id)` returns `{ id, status }` or null;
   * - a DB failure must propagate (→ 503 via the global filter), never become a 401;
   * - `this.tokens.signPair(id)` throws its own 503 on a signing failure: let it propagate;
   * - on success log `refresh.succeeded userId=… requestId=…`.
   */
  async refresh(
    refreshToken: string | undefined,
    requestId: string,
  ): Promise<TokenPair> {
    if (!refreshToken) {
      this.reject(requestId, 'missing');
    }

    const userId = await this.tokens
      .verify(refreshToken, 'refresh')
      .catch((err) => {
        if (err instanceof TokenRejectedError) {
          this.reject(requestId, err.category);
        }
        throw err;
      });

    const user = await this.users.findStatusById(userId);

    if (!user || user.status !== UserStatus.Active) {
      this.reject(requestId, 'user_inactive');
    }

    const tokenPair = await this.tokens.signPair(userId);
    this.logger.log(
      `refresh.succeeded userId=${userId} requestId=${requestId}`,
    );

    return tokenPair;
  }

  /** Same single answer as the access guard: the client can't tell expired from blocked. */
  private reject(requestId: string, category: RefreshRejectionCategory): never {
    this.logger.warn(
      `refresh.failed category=${category} requestId=${requestId}`,
    );
    throw new ApiException(
      HttpStatus.UNAUTHORIZED,
      'invalid_session',
      'Authentication required',
    );
  }
}
