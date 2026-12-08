import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import {
  DocumentBuilder,
  type OpenAPIObject,
  SwaggerModule,
} from '@nestjs/swagger';

import { ConfigService } from '@/core/config/config.service';
import {
  ACCESS_TOKEN_COOKIE,
  REFRESH_TOKEN_COOKIE,
} from '@/modules/auth/token.constants';

/**
 * OpenAPI description of the API (mentor's doc §1.6 "описание API"):
 * - Swagger UI:        GET /docs
 * - raw OpenAPI JSON:  GET /docs-json (import it into Postman / Insomnia, or generate a typed client)
 *
 * Served only when API_DOCS_ENABLED=true. Swagger UI is static files, which on Fastify are served by
 * @fastify/static; these routes are a Fastify plugin, not Nest controllers, so Nest guards don't run on them.
 */
export function setupApiDocs(
  app: NestFastifyApplication,
  config: ConfigService,
): void {
  // ConfigService.get() is typed as string; Joi has already turned "true"/"false" into a boolean.
  if (String(config.get('API_DOCS_ENABLED')) !== 'true') {
    return;
  }

  SwaggerModule.setup('docs', app, buildApiDocument(app));
}

/**
 * The OpenAPI document itself, separate from serving it: test/openapi.e2e-spec.ts builds the same
 * document to check that the security declarations match the routes' real protection.
 */
export function buildApiDocument(app: NestFastifyApplication): OpenAPIObject {
  return SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('Backend Practice API')
      .setDescription(
        'Auth, users, RBAC & file transformation service. ' +
          'Every error has the shape `{ statusCode, code, message, details? }`. ' +
          'Cross-origin POST/PUT/PATCH/DELETE from a trusted origin must send `X-CSRF-Protection: 1`, ' +
          'otherwise 403 `csrf_rejected`.',
      )
      .setVersion('1.0')
      // Auth is cookie-only (spec §1): Swagger UI can't set HttpOnly cookies itself, so these schemes
      // document the contract; in the browser the cookies from POST /auth/login are sent automatically.
      .addCookieAuth(
        ACCESS_TOKEN_COOKIE,
        {
          type: 'apiKey',
          in: 'cookie',
          description:
            'HttpOnly JWT, 15 min. Required by every route not marked public.',
        },
        ACCESS_TOKEN_COOKIE,
      )
      .addCookieAuth(
        REFRESH_TOKEN_COOKIE,
        {
          type: 'apiKey',
          in: 'cookie',
          description:
            'HttpOnly JWT, 30 days, Path=/auth/refresh: the browser sends it to that route only.',
        },
        REFRESH_TOKEN_COOKIE,
      )
      .build(),
  );
}
