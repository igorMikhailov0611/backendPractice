import type { CookieSerializeOptions } from '@fastify/cookie';
import { Injectable } from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { ConfigService } from '@/core/config/config.service';

import {
  ACCESS_TOKEN_COOKIE,
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_COOKIE,
  REFRESH_TOKEN_TTL_SECONDS,
} from './token.constants';
import type { TokenPair } from './token.service';

type AuthCookieName = typeof ACCESS_TOKEN_COOKIE | typeof REFRESH_TOKEN_COOKIE;

/**
 * Attributes shared by setCookie and clearCookie (plan B "Cookies").
 * The browser identifies a cookie by name + Path + Domain: if clear used another Path,
 * it would create a second, empty cookie and the real one would stay.
 *
 * - HttpOnly: page JavaScript (and so XSS) can't read the JWT.
 * - Secure: never sent over plain HTTP. Browsers still accept it from http://localhost.
 * - SameSite=Strict: not sent on cross-site requests (CSRF). `None` only when the frontend is
 *   on another site; then the CSRF guard is what protects mutating requests.
 * - Refresh Path=/auth/refresh: the long-lived token goes to one endpoint, not to every request.
 * - No Domain: the cookie stays on the exact host and is not shared with subdomains.
 */
export function authCookieOptions(
  name: AuthCookieName,
  crossSite: boolean,
): CookieSerializeOptions {
  return {
    httpOnly: true,
    secure: true,
    sameSite: crossSite ? 'none' : 'strict',
    path: name === ACCESS_TOKEN_COOKIE ? '/' : '/auth/refresh',
  };
}

@Injectable()
export class AuthCookies {
  private readonly crossSite: boolean;

  constructor(config: ConfigService) {
    this.crossSite = String(config.get('AUTH_COOKIE_CROSS_SITE')) === 'true';
  }

  /** Max-Age equals the token TTL, so the cookie and its JWT expire together. */
  setAuthCookies(reply: FastifyReply, pair: TokenPair): void {
    reply.setCookie(ACCESS_TOKEN_COOKIE, pair.accessToken, {
      ...authCookieOptions(ACCESS_TOKEN_COOKIE, this.crossSite),
      maxAge: ACCESS_TOKEN_TTL_SECONDS,
    });
    reply.setCookie(REFRESH_TOKEN_COOKIE, pair.refreshToken, {
      ...authCookieOptions(REFRESH_TOKEN_COOKIE, this.crossSite),
      maxAge: REFRESH_TOKEN_TTL_SECONDS,
    });
  }

  /** Clears only this browser's cookies. A copied token stays valid until `exp` (stateless contract). */
  clearAuthCookies(reply: FastifyReply): void {
    for (const name of [ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE] as const) {
      reply.clearCookie(name, authCookieOptions(name, this.crossSite));
    }
  }
}
