import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { TransformFailure } from '../transformer';

/** Characters collected before one write: a write per row would be slow, one for all would use memory. */
const BATCH = 64 * 1024;

/** Writes text pieces in batches, at the speed the disk accepts them. Ends `output`. */
export function writeText(
  pieces: AsyncIterable<string> | Iterable<string>,
  output: Writable,
): Promise<void> {
  return pipeline(
    Readable.from(
      (async function* () {
        let batch = '';
        for await (const piece of pieces) {
          batch += piece;
          if (batch.length >= BATCH) {
            yield Buffer.from(batch);
            batch = '';
          }
        }
        if (batch) yield Buffer.from(batch);
      })(),
    ),
    output,
  );
}

/** JSON can spell half of an emoji (`"\ud83d"`). UTF-8 cannot hold it and would silently write `�`. */
export function assertEncodable(text: string): void {
  if (/\p{Surrogate}/u.test(text)) {
    // with `u`: unpaired halves only
    throw new TransformFailure('structure_mismatch');
  }
}
