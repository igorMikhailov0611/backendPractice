import '@fastify/multipart';

import { HttpStatus } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ApiException } from '@/core/http/api-exception';
import { discardRest } from '@/core/http/multipart-upload';

import { PHOTO_MAX_UPLOAD_BYTES } from './photo-processor';

/** The one multipart field name the photo upload accepts. */
export const PHOTO_FIELD = 'file';

export interface PhotoUpload {
  bytes: Buffer;
  /** The part's own Content-Type, as the client declared it. Checked against the signature later. */
  declaredMime: string;
}

/** Errors from @fastify/multipart / busboy that mean "the request broke a limit or the format". */
const TOO_LARGE = 'FST_REQ_FILE_TOO_LARGE';

const badMultipart = (message: string) =>
  new ApiException(HttpStatus.BAD_REQUEST, 'bad_request', message);

/**
 * Reads EXACTLY one file part named `file` (update doc 1.3.4: "exactly one multipart file; other
 * multipart fields are forbidden"), with the photo limits:
 * - not multipart at all → 415;
 * - the file passes 5 MiB → 413, and reading STOPS there (busboy truncates, `toBuffer` throws);
 * - a second part, any text field, another field name, a broken body → 400;
 * - no file → 400.
 *
 * The original file name is never read: it is client text and must not become a path or a key.
 */
export async function readPhotoUpload(
  request: FastifyRequest,
): Promise<PhotoUpload> {
  if (!request.isMultipart()) {
    throw new ApiException(
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      'unsupported_media_type',
      'Request must be multipart/form-data',
    );
  }

  let upload: PhotoUpload | undefined;
  try {
    const parts = request.parts({
      limits: {
        fileSize: PHOTO_MAX_UPLOAD_BYTES,
        files: 1,
        fields: 0,
        parts: 1,
      },
    });
    for await (const part of parts) {
      if (part.type !== 'file' || part.fieldname !== PHOTO_FIELD || upload) {
        throw badMultipart(
          `Send exactly one file in the "${PHOTO_FIELD}" field and nothing else`,
        );
      }
      upload = { bytes: await part.toBuffer(), declaredMime: part.mimetype };
    }
  } catch (error) {
    // A refused part (e.g. the wrong field name) was never read: without this its connection stays stuck.
    discardRest(request);
    if (error instanceof ApiException) throw error;
    if ((error as { code?: string }).code === TOO_LARGE) {
      throw new ApiException(
        HttpStatus.PAYLOAD_TOO_LARGE,
        'payload_too_large',
        'The file must be at most 5 MiB',
      );
    }
    // FST_PARTS_LIMIT / FST_FILES_LIMIT / FST_FIELDS_LIMIT (extra parts) and busboy's parse errors
    // (malformed boundaries, a body cut short): all "invalid multipart" → 400 (doc 1.4).
    throw badMultipart(
      `Send exactly one file in the "${PHOTO_FIELD}" field and nothing else`,
    );
  }

  if (!upload) {
    throw badMultipart(`A file in the "${PHOTO_FIELD}" field is required`);
  }
  return upload;
}
