import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import {
  JsonWebTokenError,
  JwtService,
  NotBeforeError,
  TokenExpiredError,
} from '@nestjs/jwt';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';

import {
  ACCESS_TOKEN_TTL_SECONDS,
  JWT_ALGORITHM,
  JWT_CLOCK_TOLERANCE_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
} from './token.constants';

export type TokenUse = 'access' | 'refresh';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

/**
 * Why a token was rejected. Goes to the log only (`access.rejected category=…`);
 * the client always gets the same 401 `invalid_session` (plan A6).
 * `missing` and `user_inactive` are decided by the guard, not here.
 */
export type TokenRejectionCategory =
  | 'malformed'
  | 'signature'
  | 'expired'
  | 'claims'
  | 'token_use';

export class TokenRejectedError extends Error {
  constructor(readonly category: TokenRejectionCategory) {
    super(`token rejected: ${category}`);
    this.name = 'TokenRejectedError';
  }
}

/** The payload we sign. Exactly these six claims, nothing personal (mentor: "JWT и проверка claims"). */
interface AuthTokenPayload {
  sub: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
  token_use: TokenUse;
}

/**
 * Issues and checks the stateless access/refresh JWT pair (mentor's auth doc §1.1, "Сроки").
 * Access and refresh use different HS256 keys, so leaking one key never lets an attacker
 * mint the other kind of token.
 */
@Injectable()
export class TokenService {
  private readonly logger = new Logger(TokenService.name);
  private readonly secrets: Record<TokenUse, string>;
  private readonly ttls: Record<TokenUse, number> = {
    access: ACCESS_TOKEN_TTL_SECONDS,
    refresh: REFRESH_TOKEN_TTL_SECONDS,
  };
  private readonly issuer: string;
  private readonly audience: string;

  constructor(
    private readonly jwt: JwtService,
    config: ConfigService,
  ) {
    this.secrets = {
      access: config.get('JWT_ACCESS_SECRET'),
      refresh: config.get('JWT_REFRESH_SECRET'),
    };
    this.issuer = config.get('JWT_ISSUER');
    this.audience = config.get('JWT_AUDIENCE');
  }

  /**
   * A fresh pair; each token gets its full TTL from now.
   * A signing failure becomes 503 (mentor 1.3.1): the caller must not set any cookie.
   */
  async signPair(userId: string): Promise<TokenPair> {
    try {
      const [accessToken, refreshToken] = await Promise.all([
        this.sign(userId, 'access'),
        this.sign(userId, 'refresh'),
      ]);
      return { accessToken, refreshToken };
    } catch {
      // The error object may echo options; log the event and the id only.
      this.logger.error(`jwt.sign_failed userId=${userId}`);
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'service_unavailable',
        'Service temporarily unavailable',
      );
    }
  }

  /**
   * Returns the user id (`sub`) of a valid token of the expected kind,
   * or throws `TokenRejectedError` with the reason.
   */
  async verify(token: string, expectedUse: TokenUse): Promise<string> {
    let payload: Record<string, unknown>;
    try {
      payload = await this.jwt.verifyAsync<Record<string, unknown>>(token, {
        secret: this.secrets[expectedUse],
        algorithms: [JWT_ALGORITHM],
        issuer: this.issuer,
        audience: this.audience,
        clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS,
      });
    } catch (error) {
      throw new TokenRejectedError(categorize(error));
    }

    return assertClaims(payload, expectedUse);
  }

  private sign(userId: string, use: TokenUse): Promise<string> {
    // iat is added by the library; sub/iss/aud/exp come from the options below.
    const payload: Pick<AuthTokenPayload, 'token_use'> = { token_use: use };
    return this.jwt.signAsync(payload, {
      secret: this.secrets[use],
      algorithm: JWT_ALGORITHM,
      subject: userId,
      issuer: this.issuer,
      audience: this.audience,
      expiresIn: this.ttls[use],
    });
  }
}

/** Maps a `jsonwebtoken` error to a log category. Unknown errors count as malformed. */
function categorize(error: unknown): TokenRejectionCategory {
  if (error instanceof TokenExpiredError) return 'expired';
  if (error instanceof NotBeforeError) return 'claims';
  if (!(error instanceof JsonWebTokenError)) return 'malformed';

  const message = error.message;
  if (
    message === 'invalid signature' ||
    message === 'jwt signature is required' || // alg: none
    message === 'invalid algorithm' // e.g. HS512, RS256
  ) {
    return 'signature';
  }
  if (/^jwt (issuer|audience|subject) invalid/.test(message)) return 'claims';
  return 'malformed';
}

/**
 * The library has checked the signature, algorithm, iss, aud and exp (if present).
 * What it can't know is what *we* expect inside the payload.
 *
 * Contract: return `payload.sub` when the token is acceptable as `expectedUse`,
 * otherwise `throw new TokenRejectedError('token_use' | 'claims')`.
 */
export function assertClaims(
  payload: Record<string, unknown>,
  expectedUse: TokenUse,
): string {
  if (payload.token_use !== expectedUse) {
    throw new TokenRejectedError('token_use');
  }
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
    throw new TokenRejectedError('claims');
  }

  return payload.sub;
}
