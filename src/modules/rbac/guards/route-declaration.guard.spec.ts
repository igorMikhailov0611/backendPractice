import { ExecutionContext, Logger } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ApiException } from '@/core/http/api-exception';

import type { RouteDeclaration } from '../route-declarations';
import { RouteDeclarationsService } from '../route-declarations.service';
import { RouteDeclarationGuard } from './route-declaration.guard';

class ProbeController {}
/** A stand-in route handler: the registry is keyed by the handler function itself. */
function handler(): void {}

const PAIR = { permission: 'users', action: 'delete' };

describe('RouteDeclarationGuard', () => {
  const declarations = { find: jest.fn() };
  const guard = new RouteDeclarationGuard(
    declarations as unknown as RouteDeclarationsService,
  );
  let errors: string[];

  const run = (
    declaration: RouteDeclaration | undefined,
    headers: Record<string, string> = {},
  ) => {
    declarations.find.mockReturnValue(declaration);
    const request = { headers } as FastifyRequest;
    const context = {
      getHandler: () => handler,
      getClass: () => ProbeController,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    return { result: () => guard.canActivate(context), request };
  };

  beforeEach(() => {
    jest.resetAllMocks();
    errors = [];
    jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((m: string) => void errors.push(m));
  });
  afterEach(() => jest.restoreAllMocks());

  it('looks the handler itself up in the startup registry', () => {
    run({ kind: 'public' }).result();
    expect(declarations.find).toHaveBeenCalledWith(handler);
  });

  it('no (valid) declaration → 503 authorization_unavailable + log, nothing marked', () => {
    const { result, request } = run(undefined);

    let error: unknown;
    try {
      result();
    } catch (e: unknown) {
      error = e;
    }

    expect(error).toBeInstanceOf(ApiException);
    expect((error as ApiException).getStatus()).toBe(503);
    expect((error as ApiException).code).toBe('authorization_unavailable');
    expect(request.routeAccess).toBeUndefined();
    expect(errors).toEqual([
      'rbac.unavailable dependency=route_configuration op=ProbeController.handler',
    ]);
  });

  it('public → skip the access check, nothing required', () => {
    const { result, request } = run({ kind: 'public' });

    expect(result()).toBe(true);
    expect(request.routeAccess).toEqual({
      skipAccessCheck: true,
      required: null,
    });
  });

  it('protected → the ordinary chain with the declared pair', () => {
    const { result, request } = run({ kind: 'protected', requirement: PAIR });

    expect(result()).toBe(true);
    expect(request.routeAccess).toEqual({
      skipAccessCheck: false,
      required: PAIR,
    });
  });

  describe('receipt', () => {
    const receipt = (fallback: typeof PAIR | null): RouteDeclaration => ({
      kind: 'receipt',
      header: 'Deletion-Receipt',
      fallback,
    });

    it('header present (Fastify lowercases names) → skip the access check', () => {
      const { result, request } = run(receipt(PAIR), {
        'deletion-receipt': 'abc',
      });

      expect(result()).toBe(true);
      expect(request.routeAccess).toEqual({
        skipAccessCheck: true,
        required: null,
      });
    });

    it('header absent → the ordinary chain with the fallback pair', () => {
      const { request, result } = run(receipt(PAIR));

      result();
      expect(request.routeAccess).toEqual({
        skipAccessCheck: false,
        required: PAIR,
      });
    });

    it('header absent and no fallback → required null (PermissionGuard then denies)', () => {
      const { request, result } = run(receipt(null));

      result();
      expect(request.routeAccess).toEqual({
        skipAccessCheck: false,
        required: null,
      });
    });
  });
});
