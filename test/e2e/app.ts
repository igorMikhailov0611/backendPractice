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
    new FastifyAdapter(),
  );
  // Same as main.ts: the request id every log line carries.
  registerRequestContext(app.getHttpAdapter().getInstance());
  // Same as main.ts: without it, reply.setCookie doesn't exist and request.cookies is undefined.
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
       user_roles, grant_actions, grants, permission_actions, permissions, roles
     RESTART IDENTITY CASCADE`,
  );
  await dataSource.query(
    'UPDATE rbac_policy_state SET version = version + 1 WHERE id = 1',
  );
}

/**
 * Overrides config keys for the current test. Works because RegistrationService reads
 * the flag and the method on every call, not once at startup. Undone by `jest.restoreAllMocks()`.
 */
export function overrideConfig(
  app: NestFastifyApplication,
  values: Partial<Record<keyof Config, string>>,
): void {
  const config = app.get(ConfigService);
  const original = config.get.bind(config) as (key: keyof Config) => string;

  jest
    .spyOn(config, 'get')
    .mockImplementation((key: keyof Config) => values[key] ?? original(key));
}
