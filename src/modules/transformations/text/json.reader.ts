import { hasDuplicateJsonKey } from '@/core/http/duplicate-json-keys';

import { TransformFailure } from '../transformer';
import { readText } from './decode-text';
import { MAX_DEPTH, type TextReader } from './text-document';

/** The third reviver argument (Node 21+): a number's own text, before JS rounded it. */
type Reviver = (
  key: string,
  value: unknown,
  context: { source?: string },
) => unknown;

/**
 * JSON → tree. The built-in parser refuses `NaN`, comments and text after the root value. Added here:
 * repeated keys, too deep nesting, and numbers JS cannot hold.
 */
export const jsonReader: TextReader = {
  async read(input) {
    const text = await readText(input);

    let value: unknown;
    try {
      value = JSON.parse(text, keepNumber as never);
    } catch (error) {
      // A SyntaxError quotes the document, so only our own code goes on. A RangeError is nesting so
      // deep that the parser itself ran out of stack.
      throw error instanceof TransformFailure
        ? error
        : new TransformFailure('invalid_syntax');
    }
    if (hasDuplicateJsonKey(text)) throw new TransformFailure('invalid_syntax');
    assertDepth(value);
    return { kind: 'tree', value };
  },
};

/**
 * `12345678901234567890` would silently become `12345678901234567000`: typical for ids. A bigint keeps
 * every digit. `1e400` would become Infinity, which no target can write.
 */
const keepNumber: Reviver = (_key, value, { source }) => {
  if (typeof value !== 'number') return value;
  if (!Number.isFinite(value)) throw new TransformFailure('structure_mismatch');
  if (
    source !== undefined &&
    /^-?\d+$/.test(source) &&
    !Number.isSafeInteger(value)
  ) {
    return BigInt(source);
  }
  return value;
};

/** Level by level, without recursion: a recursive check would fail on exactly the input it looks for. */
export function assertDepth(root: unknown): void {
  let level: unknown[] = [root];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_DEPTH) throw new TransformFailure('structure_mismatch');
    level = level.flatMap((value) =>
      typeof value === 'object' && value !== null
        ? (Object.values(value) as unknown[]).filter(
            (child) => typeof child === 'object',
          )
        : [],
    );
  }
}
