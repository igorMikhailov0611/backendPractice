import type { Readable, Writable } from 'node:stream';

/**
 * The contract between the engine and one format converter (common doc 1.3.1). Loaded inside the child
 * process, so it must stay free of Nest, the database and config: that keeps the child's start fast.
 */

/** Every reason a conversion can fail, as stored in history and logs. Never a library message. */
export const TRANSFORM_ERROR_CODES = [
  'invalid_syntax', // the file does not parse as its declared format
  'invalid_encoding', // not UTF-8
  'structure_mismatch', // valid, but cannot be expressed in the target format
  'unsafe_content', // DTD, script, external reference…
  'invalid_image', // the decoder refused it
  'invalid_dimensions', // too many pixels, in or out
  'content_mismatch', // the content is another format than the extension says
  'output_too_large',
  'timeout',
  'engine_busy', // no free slot and the waiting line is full
  'engine_failed', // the process crashed, ran out of memory or hit a bug
  'client_aborted', // the client disconnected before the end
] as const;

export type TransformErrorCode = (typeof TRANSFORM_ERROR_CODES)[number];

/** Throw this from a transformer for an expected failure. Anything else becomes `engine_failed`. */
export class TransformFailure extends Error {
  constructor(readonly code: TransformErrorCode) {
    super(code);
    this.name = 'TransformFailure';
  }
}

/** Already validated by the API process; plain JSON, because it crosses a process boundary. */
export type TransformParams = Readonly<Record<string, unknown>>;

/** Safe facts for the audit log, e.g. the final `width` and `height`. */
export type TransformFacts = Readonly<Record<string, number>>;

export interface Transformer {
  /**
   * Reads all of `input` and writes the complete result to `output`. The engine counts the bytes,
   * enforces the size limit and the deadline, and deletes a partial result: none of that is done here.
   */
  transform(
    input: Readable,
    params: TransformParams,
    output: Writable,
  ): Promise<TransformFacts | void>;
}
