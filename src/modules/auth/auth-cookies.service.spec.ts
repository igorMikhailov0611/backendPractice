import fastifyCookie from '@fastify/cookie';
import Fastify, { FastifyInstance } from 'fastify';

import { ConfigService } from '@/core/config/config.service';

import { AuthCookies } from './auth-cookies.service';

const PAIR = {
  accessToken: 'access.jwt.value',
  refreshToken: 'refresh.jwt.value',
};

/**
 * A real Fastify instance + @fastify/cookie, so the assertions run on the actual
 * Set-Cookie header strings the browser would receive (units, casing, attribute names).
 */
async function setCookieHeaders(
  crossSite: boolean,
  action: 'set' | 'clear',
): Promise<string[]> {
  const cookies = new AuthCookies({
    get: () => String(crossSite),
  } as unknown as ConfigService);

  const app: FastifyInstance = Fastify();
  await app.register(fastifyCookie);
  app.post('/', (_request, reply) => {
    if (action === 'set') cookies.setAuthCookies(reply, PAIR);
    else cookies.clearAuthCookies(reply);
    return reply.status(204).send();
  });

  const response = await app.inject({ method: 'POST', url: '/' });
  await app.close();

  const header = response.headers['set-cookie'];
  return Array.isArray(header) ? header : [header!];
}

const find = (headers: string[], name: string) =>
  headers.find((h) => h.startsWith(`${name}=`))!;

describe('AuthCookies', () => {
  describe('setAuthCookies (same-site)', () => {
    let headers: string[];
    beforeAll(async () => {
      headers = await setCookieHeaders(false, 'set');
    });

    it('sets exactly two cookies', () => {
      expect(headers).toHaveLength(2);
    });

    it('access_token: HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=900', () => {
      const cookie = find(headers, 'access_token');

      expect(cookie).toContain('access_token=access.jwt.value');
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('SameSite=Strict');
      expect(cookie).toContain('Path=/;');
      expect(cookie).toContain('Max-Age=900');
    });

    it('refresh_token: Path=/auth/refresh; Max-Age=2592000', () => {
      const cookie = find(headers, 'refresh_token');

      expect(cookie).toContain('refresh_token=refresh.jwt.value');
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('SameSite=Strict');
      expect(cookie).toContain('Path=/auth/refresh');
      expect(cookie).toContain('Max-Age=2592000');
    });

    it('never sets a Domain', () => {
      for (const cookie of headers) expect(cookie).not.toMatch(/Domain=/i);
    });
  });

  it('uses SameSite=None; Secure when AUTH_COOKIE_CROSS_SITE=true', async () => {
    const headers = await setCookieHeaders(true, 'set');

    for (const cookie of headers) {
      expect(cookie).toContain('SameSite=None');
      expect(cookie).toContain('Secure');
    }
  });

  describe('clearAuthCookies', () => {
    it.each([false, true])(
      'clears both with the same Path/Secure/SameSite as set (crossSite=%p)',
      async (crossSite) => {
        const set = await setCookieHeaders(crossSite, 'set');
        const cleared = await setCookieHeaders(crossSite, 'clear');
        const attributes = (cookie: string) =>
          cookie
            .split('; ')
            .slice(1)
            .filter((a) => !/^(Max-Age|Expires)=/.test(a))
            .sort();

        for (const name of ['access_token', 'refresh_token']) {
          const clearing = find(cleared, name);

          expect(clearing.startsWith(`${name}=;`)).toBe(true);
          expect(clearing).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
          expect(attributes(clearing)).toEqual(attributes(find(set, name)));
        }
      },
    );
  });
});
