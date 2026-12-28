import type { Readable } from 'node:stream';

import { TransformFailure } from '../transformer';

/** First bytes of files that are clearly not text, whatever their extension claims. */
const BINARY_SIGNATURES = [
  Buffer.from([0x89, 0x50, 0x4e, 0x47]), // PNG
  Buffer.from([0xff, 0xd8, 0xff]), // JPEG
  Buffer.from('%PDF-'),
  Buffer.from([0x50, 0x4b, 0x03, 0x04]), // ZIP, and so .xlsx / .docx
];
const UTF16_MARKS = [Buffer.from([0xff, 0xfe]), Buffer.from([0xfe, 0xff])];
/** Enough bytes to recognise all of the above. */
const HEAD_BYTES = 5;

const startsWithAny = (head: Buffer, marks: readonly Buffer[]) =>
  marks.some((mark) => head.subarray(0, mark.length).equals(mark));

/**
 * Bytes → text, chunk by chunk, UTF-8 only (text doc "Encoding and limits").
 *
 * - another kind of file (known signature, or a NUL byte, which text never contains) → 415;
 * - UTF-16 or invalid UTF-8 → 400. `fatal: true`: by default a decoder silently turns bad bytes into
 *   `�`, which would damage the data without anyone noticing.
 *
 * The decoder drops a BOM at the start and keeps a character that is split between two chunks.
 */
export async function* decodeText(input: Readable): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const decode = (bytes?: Buffer) => {
    try {
      return decoder.decode(bytes, { stream: bytes !== undefined });
    } catch {
      throw new TransformFailure('invalid_encoding');
    }
  };

  let head: Buffer | null = Buffer.alloc(0);
  for await (const chunk of input as AsyncIterable<Buffer>) {
    let bytes = chunk;
    if (head) {
      bytes = Buffer.concat([head, chunk]);
      if (bytes.length < HEAD_BYTES) {
        head = bytes;
        continue;
      }
      head = null;
      checkHead(bytes);
    }
    if (bytes.includes(0)) throw new TransformFailure('content_mismatch');
    yield decode(bytes);
  }
  if (head) {
    checkHead(head); // a file shorter than HEAD_BYTES
    if (head.includes(0)) throw new TransformFailure('content_mismatch');
    yield decode(head);
  }
  yield decode(); // an unfinished character at the very end fails here
}

function checkHead(head: Buffer): void {
  // Before the NUL check: UTF-16 text is full of NUL bytes, but it is an encoding problem.
  if (startsWithAny(head, UTF16_MARKS)) {
    throw new TransformFailure('invalid_encoding');
  }
  if (startsWithAny(head, BINARY_SIGNATURES)) {
    throw new TransformFailure('content_mismatch');
  }
}

/** The whole text, for formats whose parser needs it at once. Bounded by the upload limit. */
export async function readText(input: Readable): Promise<string> {
  let text = '';
  for await (const part of decodeText(input)) text += part;
  return text;
}
