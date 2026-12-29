import { StreamableFile } from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import type { ConvertedFile } from './transformations.service';

/** Aborts when the connection closes before the answer was fully sent. */
export function clientGoneSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once('close', () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
  return controller.signal;
}

/** Common headers of both convert endpoints (text doc 1.3.1, image doc 1.3.1 "Responses"). */
export function sendConvertedFile(
  file: ConvertedFile,
  reply: FastifyReply,
): StreamableFile {
  // `nosniff` + `attachment`: a browser must never open a stranger's content as a page of this site.
  void reply.header('X-Content-Type-Options', 'nosniff');
  void reply.header('Cache-Control', 'private, no-store');
  return new StreamableFile(file.stream, {
    type: file.contentType,
    length: file.size,
    disposition: `attachment; filename="${file.fileName}"`,
  });
}
