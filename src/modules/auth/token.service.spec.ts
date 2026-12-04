import { HttpStatus } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as jsonwebtoken from 'jsonwebtoken';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';

import {
  TokenRejectedError,
  TokenRejectionCategory,
  TokenService,
  TokenUse,
} from './token.service';

const CONFIG: Record<string, string> = {
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'r'.repeat(32),
  JWT_ISSUER: 'test-issuer',
  JWT_AUDIENCE: 'test-audience',
};
const USER_ID = '6f1c2d3e-0000-4000-8000-000000000042';

const config = {
  get: (key: string) => CONFIG[key],
} as unknown as ConfigService;
const tokens = new TokenService(new JwtService({}), config);

/** A token signed outside TokenService, the way an attacker or a buggy client could build one. */
function forge(
  payload: Record<string, unknown>,
  options: jsonwebtoken.SignOptions = {},
  secret = CONFIG.JWT_ACCESS_SECRET,
): string {
  return jsonwebtoken.sign(payload, secret, {
    algorithm: 'HS256',
    issuer: CONFIG.JWT_ISSUER,
    audience: CONFIG.JWT_AUDIENCE,
    expiresIn: 900,
    ...options,
  });
}

const b64 = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

async function rejection(
  token: string,
  use: TokenUse = 'access',
): Promise<TokenRejectionCategory> {
  try {
    await tokens.verify(token, use);
  } catch (error) {
    if (error instanceof TokenRejectedError) return error.category;
    throw error;
  }
  throw new Error('token was accepted');
}

describe('TokenService', () => {
  afterEach(() => jest.restoreAllMocks());

  describe('signPair', () => {
    it('issues an access and a refresh token that verify as their own kind', async () => {
      const pair = await tokens.signPair(USER_ID);

      await expect(tokens.verify(pair.accessToken, 'access')).resolves.toBe(
        USER_ID,
      );
      await expect(tokens.verify(pair.refreshToken, 'refresh')).resolves.toBe(
        USER_ID,
      );
    });

    it('puts exactly sub, iss, aud, iat, exp, token_use in the payload', async () => {
      const { accessToken } = await tokens.signPair(USER_ID);
      const decoded = jsonwebtoken.decode(accessToken, { complete: true })!;

      expect(decoded.header).toEqual({ alg: 'HS256', typ: 'JWT' });
      expect(Object.keys(decoded.payload).sort()).toEqual(
        ['aud', 'exp', 'iat', 'iss', 'sub', 'token_use'].sort(),
      );
    });

    it('gives access 15 minutes and refresh 30 days', async () => {
      const pair = await tokens.signPair(USER_ID);
      const ttl = (token: string) => {
        const { iat, exp } = jsonwebtoken.decode(
          token,
        ) as jsonwebtoken.JwtPayload;
        return exp! - iat!;
      };

      expect(ttl(pair.accessToken)).toBe(900);
      expect(ttl(pair.refreshToken)).toBe(2_592_000);
    });

    it('turns a signing failure into 503 service_unavailable', async () => {
      const jwt = new JwtService({});
      jest.spyOn(jwt, 'signAsync').mockRejectedValue(new Error('boom'));
      const failing = new TokenService(jwt, config);

      const error = await failing.signPair(USER_ID).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ApiException);
      expect((error as ApiException).getStatus()).toBe(
        HttpStatus.SERVICE_UNAVAILABLE,
      );
      expect((error as ApiException).code).toBe('service_unavailable');
    });
  });

  describe('verify: token kind', () => {
    it('rejects a real refresh token used as access (different key)', async () => {
      const { refreshToken } = await tokens.signPair(USER_ID);

      expect(await rejection(refreshToken, 'access')).toBe('signature');
    });

    it('rejects an access token used as refresh (different key)', async () => {
      const { accessToken } = await tokens.signPair(USER_ID);

      expect(await rejection(accessToken, 'refresh')).toBe('signature');
    });

    it('rejects token_use=refresh even when signed with the access key', async () => {
      const token = forge({ token_use: 'refresh' }, { subject: USER_ID });

      expect(await rejection(token, 'access')).toBe('token_use');
    });

    it('rejects a token with no token_use', async () => {
      const token = forge({}, { subject: USER_ID });

      expect(await rejection(token, 'access')).toBe('token_use');
    });
  });

  describe('verify: algorithm', () => {
    it('rejects alg: none (no signature)', async () => {
      const now = Math.floor(Date.now() / 1000);
      const token = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
        sub: USER_ID,
        iss: CONFIG.JWT_ISSUER,
        aud: CONFIG.JWT_AUDIENCE,
        iat: now,
        exp: now + 900,
        token_use: 'access',
      })}.`;

      expect(await rejection(token)).toBe('signature');
    });

    it('rejects HS512 even with the right key', async () => {
      const token = forge(
        { token_use: 'access' },
        { subject: USER_ID, algorithm: 'HS512' },
      );

      expect(await rejection(token)).toBe('signature');
    });

    it('rejects a token signed with an unknown key', async () => {
      const token = forge(
        { token_use: 'access' },
        { subject: USER_ID },
        'x'.repeat(32),
      );

      expect(await rejection(token)).toBe('signature');
    });
  });

  describe('verify: claims', () => {
    it('rejects a wrong issuer', async () => {
      const token = forge(
        { token_use: 'access' },
        { subject: USER_ID, issuer: 'someone-else' },
      );

      expect(await rejection(token)).toBe('claims');
    });

    it('rejects a wrong audience', async () => {
      const token = forge(
        { token_use: 'access' },
        { subject: USER_ID, audience: 'another-app' },
      );

      expect(await rejection(token)).toBe('claims');
    });

    it('rejects an empty sub', async () => {
      const token = forge({ token_use: 'access', sub: '' });

      expect(await rejection(token)).toBe('claims');
    });

    it('rejects a missing sub', async () => {
      const token = forge({ token_use: 'access' });

      expect(await rejection(token)).toBe('claims');
    });

    it('rejects a non-string sub', async () => {
      const token = forge({ token_use: 'access', sub: 42 });

      expect(await rejection(token)).toBe('claims');
    });
  });

  describe('verify: expiry and the 30 s clock tolerance', () => {
    const at = (unixSeconds: number) =>
      jest.spyOn(Date, 'now').mockReturnValue(unixSeconds * 1000);

    it('still accepts a token 29 s after exp', async () => {
      const { accessToken } = await tokens.signPair(USER_ID);
      const { exp } = jsonwebtoken.decode(
        accessToken,
      ) as jsonwebtoken.JwtPayload;

      at(exp! + 29);

      await expect(tokens.verify(accessToken, 'access')).resolves.toBe(USER_ID);
    });

    it('rejects it exactly 30 s after exp', async () => {
      const { accessToken } = await tokens.signPair(USER_ID);
      const { exp } = jsonwebtoken.decode(
        accessToken,
      ) as jsonwebtoken.JwtPayload;

      at(exp! + 30);

      expect(await rejection(accessToken)).toBe('expired');
    });
  });

  describe('verify: garbage', () => {
    it.each(['', 'not-a-jwt', 'a.b.c', 'a.b'])(
      'rejects %p as malformed',
      async (token) => {
        expect(await rejection(token)).toBe('malformed');
      },
    );
  });
});
