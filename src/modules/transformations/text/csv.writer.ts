import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { stringify } from 'csv-stringify';

import { TransformFailure } from '../transformer';
import { type Table, tableOf, type TextWriter } from './text-document';
import { assertEncodable } from './write-text';

const mismatch = () => new TransformFailure('structure_mismatch');

/**
 * Table → CSV. `csv-stringify` quotes what needs quoting. Two settings keep a round trip exact: an
 * empty cell is written as `""`, or a one-column row would become a blank line, which readers skip;
 * and any line break is quoted, not only `\n`.
 *
 * Cells that start with `=` or `+` are written unchanged. A spreadsheet may run them as formulas, but
 * changing them would corrupt the data for every other program.
 */
export const csvWriter: TextWriter = {
  async write(document, output) {
    const table =
      document.kind === 'table'
        ? document
        : (document.toTable ?? toTable)(document.value);
    table.columns.forEach(assertEncodable);
    await pipeline(
      Readable.from(
        (async function* () {
          yield table.columns;
          for await (const row of table.rows) {
            row.forEach(assertEncodable);
            yield row;
          }
        })(),
      ),
      stringify({ quoted_empty: true, quoted_match: /[\r\n\uFEFF]/ }),
      output,
    );
  },
};

/** JSON and YAML: an array of objects. */
const toTable = (value: unknown): Table => {
  if (!Array.isArray(value)) throw mismatch();
  return tableOf(value, (record) => {
    if (
      typeof record !== 'object' ||
      record === null ||
      Array.isArray(record)
    ) {
      throw mismatch();
    }
    return new Map(Object.entries(record));
  });
};
