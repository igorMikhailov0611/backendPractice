import { Controller, Get } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';

import { Public } from '@/modules/auth/decorators/public.decorator';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';
import { RouteDeclarationsService } from '@/modules/rbac/route-declarations.service';

import { createE2eApp } from './e2e/app';

/** Counts handler calls: a 503 for a bad declaration must happen BEFORE the handler runs. */
const handlerCalls = { undeclared: 0, publicWithPair: 0 };

@Controller('e2e-declarations')
class DeclarationProbeController {
  /** No @Public(), no @RequirePermission: forgotten declaration. */
  @Get('undeclared')
  undeclared(): string {
    handlerCalls.undeclared++;
    return 'reached';
  }

  /** Contradictory: public AND a pair. */
  @Get('public-with-pair')
  @Public()
  @RequirePermission('users', 'read')
  publicWithPair(): string {
    handlerCalls.publicWithPair++;
    return 'reached';
  }

  /** Valid protected route: passes this guard, then the access check answers 401. */
  @Get('protected')
  @RequirePermission('users', 'read')
  protectedRoute(): string {
    return 'reached';
  }
}

const AUTHORIZATION_UNAVAILABLE = {
  statusCode: 503,
  code: 'authorization_unavailable',
  message: 'Authorization is temporarily unavailable',
};

describe('Route declarations (e2e, authorization doc 1.3.2)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await createE2eApp({ controllers: [DeclarationProbeController] });
  });

  afterAll(async () => {
    await app.close();
  });

  const get = (url: string) => app.inject({ method: 'GET', url });

  it('the app still starts, but reports the declarations as invalid (readiness)', () => {
    expect(app.get(RouteDeclarationsService).allValid).toBe(false);
  });

  it('undeclared route → 503 authorization_unavailable, handler not called (not 401)', async () => {
    const res = await get('/e2e-declarations/undeclared');

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject(AUTHORIZATION_UNAVAILABLE);
    expect(handlerCalls.undeclared).toBe(0);
  });

  it('public + pair → 503 authorization_unavailable, handler not called', async () => {
    const res = await get('/e2e-declarations/public-with-pair');

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject(AUTHORIZATION_UNAVAILABLE);
    expect(handlerCalls.publicWithPair).toBe(0);
  });

  it('a valid pair passes this guard; without a session the access check answers 401', async () => {
    const res = await get('/e2e-declarations/protected');

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'invalid_session' });
  });

  it('existing public routes still work', async () => {
    const res = await get('/health');

    expect(res.statusCode).toBe(200);
  });
});
