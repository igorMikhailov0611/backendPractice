import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import compression from '@fastify/compress';
import fastifyCookie from '@fastify/cookie';
import {
  initializeTransactionalContext,
  StorageDriver,
} from 'typeorm-transactional';

import { AppModule } from './core/app/app.module';
import { ConfigService } from '@/core/config/config.service';
import { parseTrustedOrigins } from '@/core/config/config.validation';
import { setupApiDocs } from '@/core/docs/api-docs';
import {
  FASTIFY_MAX_PARAM_LENGTH,
  FASTIFY_REQUEST_TIMEOUT_MS,
} from '@/core/http/fastify.constants';
import { registerMultipart } from '@/core/http/multipart';
import { AppLogger } from '@/core/logging/app-logger';
import { registerRequestContext } from '@/core/logging/request-context';

async function bootstrap() {
  initializeTransactionalContext({ storageDriver: StorageDriver.AUTO });

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      maxParamLength: FASTIFY_MAX_PARAM_LENGTH,
      requestTimeout: FASTIFY_REQUEST_TIMEOUT_MS,
    }),
    // Config is only available once the app exists. Startup lines are held back until
    // useLogger() below, so they also come out in the configured format.
    // rawBody: keep the JSON bytes as `request.rawBody`, so StrictJsonBodyInterceptor can find
    // repeated keys (JSON.parse silently keeps the last one). Parsing itself is unchanged.
    { bufferLogs: true, rawBody: true },
  );

  // Must be the first hook: every guard, handler and filter below reads the request id from it.
  registerRequestContext(app.getHttpAdapter().getInstance());

  await app.register(compression);

  const configService = app.get(ConfigService);

  app.useLogger(
    new AppLogger({
      json: String(configService.get('LOG_JSON')) === 'true',
    }),
  );

  // Exact origins only: `*` is not allowed together with credentials (mentor 1.3.3).
  // X-CSRF-Protection must be allowed, or the preflight blocks every cross-origin POST.
  // Idempotency-Key / Deletion-Receipt: request headers of the user-deletion endpoints (deletion plan).
  app.enableCors({
    origin: parseTrustedOrigins(configService.get('TRUSTED_ORIGINS')),
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    allowedHeaders: [
      'Content-Type',
      'X-CSRF-Protection',
      'Idempotency-Key',
      'Deletion-Receipt',
    ],
    credentials: true,
    preflightContinue: false,
    optionsSuccessStatus: 204,
  });

  // multipart/form-data for PUT /users/{id}/photo. Parses nothing until a handler asks for parts.
  await registerMultipart(app);

  await app.register(fastifyCookie, {
    secret: configService.get('COOKIE_SECRET'),
  });

  setupApiDocs(app, configService);

  // SIGTERM / SIGINT → the shutdown hooks run: conversions are stopped and recorded, temp folders deleted.
  // Without it Node exits at once, and no cleanup code runs.
  app.enableShutdownHooks();

  const port = configService.get('PORT');

  await app.listen(port);
}

// `void`: nothing to await at the top level. A startup failure is an unhandled rejection, which
// makes Node exit with code 1: the behaviour we want for a process that could not start.
void bootstrap();
