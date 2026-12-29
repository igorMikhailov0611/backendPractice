import { StreamableFile } from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { SAVE_STATUS_HEADER, TRANSFORMATION_ID_HEADER } from '@/core/http/cors';

import { TransformationStorageStatus } from './history/transformation.entity';
import type {
  ConversionOutput,
  ConvertedFile,
} from './transformations.service';

/** Aborts when the connection closes before the answer was fully sent. */
export function clientGoneSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once('close', () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
  return controller.signal;
}

/** A file as the answer: of a conversion or of a download (text and image doc 1.3.1, storage doc 1.3.2). */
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

/** The answer of both convert endpoints: the file, and where to find it later (storage doc 1.3.1). */
export function sendConversion(
  output: ConversionOutput,
  reply: FastifyReply,
): StreamableFile {
  void reply.header(TRANSFORMATION_ID_HEADER, output.transformationId);
  void reply.header(SAVE_STATUS_HEADER, output.saveStatus);
  return sendConvertedFile(output, reply);
}

/** The same two headers for OpenAPI. */
export const CONVERSION_HEADERS = {
  [TRANSFORMATION_ID_HEADER]: {
    description: '`id` of this conversion in the history',
    schema: { type: 'string', format: 'uuid' },
  },
  [SAVE_STATUS_HEADER]: {
    description:
      '`pending` = the copy is being saved, `error` = it could not be saved, `not_requested` = no ' +
      '`save=true`. The final state is in the history',
    schema: {
      type: 'string',
      enum: [
        TransformationStorageStatus.NotRequested,
        TransformationStorageStatus.Pending,
        TransformationStorageStatus.Error,
      ],
    },
  },
};
