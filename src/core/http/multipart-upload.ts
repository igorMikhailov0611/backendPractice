import '@fastify/multipart';

import { createWriteStream } from 'node:fs';
import { extname } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { HttpStatus } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { tempUnavailable } from '@/core/temp/temp-workspace';

import { ApiException } from './api-exception';

/** What the client DECLARED about its file. Both values are only claims until the content is parsed. */
export interface DeclaredFile {
  /** Lower case, without the dot; '' when there is none. The full name never leaves this module. */
  extension: string;
  /** Lower case. */
  mimeType: string;
}

export interface UploadOptions<TField extends string, TFile> {
  /** Name of the one file part. */
  fileField: string;
  /** Text fields that may be sent, each at most once. Anything else → 400. */
  textFields: readonly TField[];
  /** Max bytes of one text field. */
  maxFieldBytes: number;
  /** Where the bytes go. Must not exist yet. */
  destination: string;
  /**
   * Called BEFORE the first byte is stored: throw (415) to refuse the file, or return its size limit
   * and whatever the caller wants back as `file`.
   */
  accept: (declared: DeclaredFile) => { maxBytes: number; file: TFile };
}

export interface Upload<TField extends string, TFile> {
  file: TFile;
  /** Bytes written to `destination`. */
  size: number;
  fields: Partial<Record<TField, string>>;
}

const badRequest = (message: string) =>
  new ApiException(HttpStatus.BAD_REQUEST, 'bad_request', message);

const tooLarge = (maxBytes: number) =>
  new ApiException(
    HttpStatus.PAYLOAD_TOO_LARGE,
    'payload_too_large',
    `The file must be at most ${maxBytes} bytes`,
  );

/**
 * Streams ONE file from a multipart request to disk, plus a fixed set of text fields, in any order
 * (common doc 1.3.2 step 4). Memory use stays at one small chunk whatever the file size.
 *
 * - not multipart → 415;
 * - missing or empty file, a second file, an unknown, repeated or oversized field, a broken body → 400;
 * - the file passes its limit → 413, and nothing after that point is stored;
 * - the disk fails → 503.
 *
 * Fields may come AFTER the file, so they can only be validated by the caller, once this returns. On
 * any error a partial file may be left at `destination`: the caller's workspace removes it.
 */
export async function readUpload<TField extends string, TFile>(
  request: FastifyRequest,
  options: UploadOptions<TField, TFile>,
): Promise<Upload<TField, TFile>> {
  if (!request.isMultipart()) {
    throw new ApiException(
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      'unsupported_media_type',
      'Request must be multipart/form-data',
    );
  }

  const { fileField, textFields } = options;
  let stored: { file: TFile; size: number } | undefined;
  const fields: Partial<Record<TField, string>> = {};

  try {
    const parts = request.parts({
      limits: {
        files: 1,
        fields: textFields.length,
        parts: textFields.length + 1,
        fieldSize: options.maxFieldBytes,
        // The limit depends on the format, which is known only when the part starts: `store` counts.
        fileSize: Infinity,
      },
    });

    for await (const part of parts) {
      if (part.type === 'file') {
        if (part.fieldname !== fileField || stored) {
          throw badRequest(
            `Send exactly one file, in the "${fileField}" field`,
          );
        }
        const accepted = options.accept({
          extension: extname(part.filename ?? '')
            .slice(1)
            .toLowerCase(),
          mimeType: part.mimetype.trim().toLowerCase(),
        });
        const size = await store(
          part.file,
          options.destination,
          accepted.maxBytes,
        );
        if (size === 0) throw badRequest('The file is empty');
        stored = { file: accepted.file, size };
        continue;
      }

      const name = textFields.find((field) => field === part.fieldname);
      if (name === undefined || fields[name] !== undefined) {
        throw badRequest(
          `Allowed fields, each at most once: ${[fileField, ...textFields].join(', ')}`,
        );
      }
      // Not a string = the client sent the part as application/json and the plugin parsed it, dropping
      // repeated keys on the way. The docs define every field as a string.
      if (part.valueTruncated || typeof part.value !== 'string') {
        throw badRequest(
          `"${name}" must be plain text of at most ${options.maxFieldBytes} bytes`,
        );
      }
      fields[name] = part.value;
    }
  } catch (error) {
    discardRest(request);
    if (error instanceof ApiException) throw error;
    // Limits (FST_PARTS_LIMIT…), malformed boundaries, a body cut short, a client that disconnected.
    throw badRequest('Invalid multipart body');
  }

  if (!stored) {
    throw badRequest(`A file in the "${fileField}" field is required`);
  }
  return { ...stored, fields };
}

/**
 * Reads and throws away what the client is still sending after a refusal. Without it the request stays
 * paused: the response goes out, but the socket is stuck until a timeout, and a few large refused
 * uploads would hold connections open for minutes. Closing the socket instead would hit the client in
 * mid-send, and many clients then report a broken connection, never the 413.
 *
 * `unpipe` first: the bytes must not reach the parser, and the parser's own later `unpipe` would pause
 * the request again. Bounded by FASTIFY_REQUEST_TIMEOUT_MS. Also used by the photo upload.
 */
export function discardRest(request: FastifyRequest): void {
  request.raw.unpipe();
  request.raw.resume();
}

/** Counts while copying, so an oversized file is refused at the limit, not after it is on disk. */
async function store(
  source: Readable,
  destination: string,
  maxBytes: number,
): Promise<number> {
  let size = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > maxBytes) done(tooLarge(maxBytes));
      else done(null, chunk);
    },
  });

  // `wx`: fail if the path exists, never overwrite or follow a planted link. 0600: owner only.
  const file = createWriteStream(destination, { flags: 'wx', mode: 0o600 });
  // `pipeline` reports one error for three streams. A disk failure is ours (503), the rest is the
  // client's (400), so remember whether the DISK stream failed on its own with a system error.
  let diskFailed = false;
  file.on('error', (error: NodeJS.ErrnoException) => {
    if (error.syscall !== undefined) diskFailed = true;
  });

  try {
    // Backpressure: a slow disk pauses the socket instead of filling memory.
    await pipeline(source, counter, file);
  } catch (error) {
    if (diskFailed) throw tempUnavailable();
    throw error;
  }
  return size;
}
