import type { TextWriter } from './text-document';
import { writeText } from './write-text';

/**
 * → JSON. A table becomes an array of objects (text doc 1.3.2), written row by row, so its size does
 * not matter for memory. `JSON.stringify` still writes every name and value; only the brackets and
 * commas between them are ours, which also keeps the columns in their CSV order.
 */
export const jsonWriter: TextWriter = {
  write(document, output) {
    if (document.kind === 'tree') {
      return writeText([JSON.stringify(document.value, writeBigInt)], output);
    }
    const { columns, rows } = document;
    const names = columns.map((name) => JSON.stringify(name));
    return writeText(
      (async function* () {
        yield '[';
        let separator = '';
        for await (const row of rows) {
          const members = row.map(
            (cell, i) => `${names[i]}:${JSON.stringify(cell)}`,
          );
          yield `${separator}{${members.join(',')}}`;
          separator = ',';
        }
        yield ']';
      })(),
      output,
    );
  },
};

/** `JSON.stringify` throws on a bigint; `rawJSON` (Node 21+) writes its digits as a plain number. */
const writeBigInt = (_key: string, value: unknown): unknown =>
  typeof value === 'bigint'
    ? (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(
        String(value),
      )
    : value;
