import fastifyCookie from '@fastify/cookie';
import type { Type } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import {
  initializeTransactionalContext,
  StorageDriver,
} from 'typeorm-transactional';

import { AppModule } from '@/core/app/app.module';
import { ConfigService } from '@/core/config/config.service';
import { Config } from '@/core/config/config.types';
import { parseTrustedOrigins } from '@/core/config/config.validation';
import { corsOptions } from '@/core/http/cors';
import {
  FASTIFY_MAX_PARAM_LENGTH,
  FASTIFY_REQUEST_TIMEOUT_MS,
} from '@/core/http/fastify.constants';
import { registerMultipart } from '@/core/http/multipart';
import { registerRequestContext } from '@/core/logging/request-context';

/**
 * The real AppModule on Fastify, like main.ts. HTTP calls go through `app.inject()` (no open port).
 * `controllers`: test-only routes, e.g. a protected probe before any real protected endpoint exists.
 * Global guards (APP_GUARD) apply to them like to any other route.
 */
export async function createE2eApp(
  options: { controllers?: Type[] } = {},
): Promise<NestFastifyApplication> {
  // DatabaseModule registers its DataSource with typeorm-transactional, which needs the context first.
  initializeTransactionalContext({ storageDriver: StorageDriver.AUTO });

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
    controllers: options.controllers ?? [],
  }).compile();

  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      maxParamLength: FASTIFY_MAX_PARAM_LENGTH,
      requestTimeout: FASTIFY_REQUEST_TIMEOUT_MS,
    }),
    // Same as main.ts: StrictJsonBodyInterceptor reads `request.rawBody`.
    { rawBody: true },
  );
  // Same as main.ts: the request id every log line carries.
  registerRequestContext(app.getHttpAdapter().getInstance());
  // Same as main.ts: the real CORS settings.
  app.enableCors(
    corsOptions(
      parseTrustedOrigins(app.get(ConfigService).get('TRUSTED_ORIGINS')),
    ),
  );
  // Same as main.ts: without it, reply.setCookie doesn't exist and request.cookies is undefined.
  // Same as main.ts: multipart parsing for the photo upload (strict global limits, see the helper).
  await registerMultipart(app);
  await app.register(fastifyCookie, {
    secret: app.get(ConfigService).get('COOKIE_SECRET'),
  });
  await app.init();
  // Fastify loads plugins asynchronously; wait until it is ready to serve.
  await app.getHttpAdapter().getInstance().ready();

  return app;
}

/**
 * Empties the auth and RBAC tables. Refuses to run on anything but a `*_test` database.
 * The `rbac_policy_state` singleton is kept (its CHECK forbids re-creating it freely) and its
 * version is bumped, so a snapshot cached by a previous test is reloaded, never reused.
 */
export async function resetDatabase(
  app: NestFastifyApplication,
): Promise<void> {
  const dataSource = app.get(DataSource);
  const database = String(dataSource.options.database);

  if (!database.endsWith('_test')) {
    throw new Error(`Refusing to TRUNCATE "${database}": not a test database`);
  }

  await dataSource.query(
    `TRUNCATE registration_challenges, login_challenges, login_failures, users,
       user_roles, grant_actions, grants, permission_actions, permissions, roles,
       email_change_challenges, storage_cleanup_jobs, deletion_challenges, deletion_jobs,
       transformations
     RESTART IDENTITY CASCADE`,
  );
  await dataSource.query(
    'UPDATE rbac_policy_state SET version = version + 1 WHERE id = 1',
  );
}

type ConfigOverrides = Partial<Record<keyof Config, string>>;

/** The merged overrides behind each active `config.get` spy. Gone with the spy (WeakMap). */
const activeOverrides = new WeakMap<object, ConfigOverrides>();

/**
 * Overrides config keys for the current test. Works because the services read config on every
 * call, not once at startup. Undone by `jest.restoreAllMocks()`.
 *
 * Calls LAYER: `overrideConfig(app, {A})` then `overrideConfig(app, {B})` → both A and B are
 * overridden, later values win. Every key falls back to the REAL `ConfigService.get`, never to the
 * current `config.get`: jest.spyOn on an existing spy returns that same spy, so falling back to
 * "whatever get is now" made the spy call itself forever on any key it didn't override.
 */
export function overrideConfig(
  app: NestFastifyApplication,
  values: ConfigOverrides,
): void {
  const config = app.get(ConfigService);
  const real = ConfigService.prototype.get.bind(config) as (
    key: keyof Config,
  ) => string;

  // Still spied from an earlier call in this test → build on its values; after a restore → fresh.
  // Read as a plain value: only its identity matters here, it is never called.
  const current: unknown = Reflect.get(config, 'get');
  const earlier = jest.isMockFunction(current)
    ? (activeOverrides.get(current) ?? {})
    : {};
  const merged: ConfigOverrides = { ...earlier, ...values };

  const spy = jest
    .spyOn(config, 'get')
    .mockImplementation((key: keyof Config) => merged[key] ?? real(key));
  activeOverrides.set(spy, merged);
}
