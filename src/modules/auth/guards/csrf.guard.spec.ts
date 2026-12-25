import { ExecutionContext, Logger } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';

import { ProtectedChain } from '../access/protected-chain.service';
import { CsrfGuard } from './csrf.guard';

const TRUSTED = 'https://app.example.com';

/**
 * The rules themselves are covered by csrf-decision.spec.ts. This proves the GUARD feeds them the
 * right facts from a Fastify request, and turns a refusal into 403 csrf_rejected + a safe log line.
 */
describe('CsrfGuard', () => {
  const config = { get: jest.fn() };
  let guard: CsrfGuard;
  let warnings: string[];

  const contextFor = (request: Partial<FastifyRequest>) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'POST',
          protocol: 'http',
          host: 'api.example.com',
          headers: {},
          ...request,
        }),
      }),
    }) as unknown as ExecutionContext;

  const outcome = (request: Partial<FastifyRequest>) => {
    try {
      return guard.canActivate(contextFor(request));
    } catch (e) {
      return e as ApiException;
    }
  };

  beforeEach(() => {
    jest.resetAllMocks();
    config.get.mockReturnValue(`${TRUSTED}, http://localhost:4200`);
    // The guard delegates to the real chain; the CSRF step needs nothing but the config.
    guard = new CsrfGuard(
      new ProtectedChain(
        null as never,
        null as never,
        null as never,
        config as unknown as ConfigService,
      ),
    );
    warnings = [];
    jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation((m: string) => void warnings.push(m));
  });
  afterEach(() => jest.restoreAllMocks());

  it('reads TRUSTED_ORIGINS once, at construction', () => {
    expect(config.get).toHaveBeenCalledWith('TRUSTED_ORIGINS');
  });

  it('GET from anywhere → allowed', () => {
    expect(
      outcome({ method: 'GET', headers: { origin: 'https://evil.test' } }),
    ).toBe(true);
  });

  it('POST with no Origin (curl, server-to-server) → allowed', () => {
    expect(outcome({})).toBe(true);
  });

  it('POST from its own origin (built from protocol + host) → allowed', () => {
    expect(outcome({ headers: { origin: 'http://api.example.com' } })).toBe(
      true,
    );
  });

  it('POST from a trusted origin with X-CSRF-Protection: 1 → allowed', () => {
    expect(
      outcome({
        headers: { origin: TRUSTED, 'x-csrf-protection': '1' },
      }),
    ).toBe(true);
  });

  it('POST from an untrusted origin → 403 csrf_rejected, Origin value NOT logged', () => {
    const result = outcome({ headers: { origin: 'https://evil.test' } });

    expect(result).toBeInstanceOf(ApiException);
    expect((result as ApiException).getStatus()).toBe(403);
    expect((result as ApiException).code).toBe('csrf_rejected');
    expect(warnings).toEqual(['csrf.rejected reason=untrusted_origin']);
    expect(warnings.join()).not.toContain('evil');
  });

  it('trusted origin without the header → 403 missing_header', () => {
    const result = outcome({ headers: { origin: TRUSTED } });

    expect((result as ApiException).code).toBe('csrf_rejected');
    expect(warnings).toEqual(['csrf.rejected reason=missing_header']);
  });

  it('a header sent twice (array) counts as absent → 403', () => {
    const result = outcome({
      headers: { origin: TRUSTED, 'x-csrf-protection': ['1', '1'] },
    } as unknown as Partial<FastifyRequest>);

    expect((result as ApiException).code).toBe('csrf_rejected');
  });

  it('Origin sent twice (array) counts as absent → allowed like curl', () => {
    expect(
      outcome({
        headers: { origin: ['https://evil.test', TRUSTED] },
      } as unknown as Partial<FastifyRequest>),
    ).toBe(true);
  });
});
