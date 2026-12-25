import multipart from '@fastify/multipart';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

/**
 * Registers `multipart/form-data` parsing (update doc 1.3.4: `PUT /users/{id}/photo`). Called by
 * main.ts and test/e2e/app.ts, so tests parse uploads exactly like production.
 *
 * The plugin only marks the request as multipart; nothing is read until a handler iterates
 * `request.parts()`. So 401 / 403 (guards) answer BEFORE a single byte of a 5 MiB upload is read.
 *
 * Global defaults that fail CLOSED: one small part, no fields. A route that accepts uploads passes
 * its own, explicit limits to `request.parts()` (photo-upload.ts).
 */
export async function registerMultipart(
  app: NestFastifyApplication,
): Promise<void> {
  await app.register(multipart, {
    limits: {
      fieldNameSize: 100,
      fields: 0,
      files: 1,
      parts: 1,
      headerPairs: 20,
      fileSize: 1024 * 1024,
    },
  });
}
