import type { Readable, Writable } from 'node:stream';

import { TransformFailure } from '../transformer';

const mismatch = () => new TransformFailure('structure_mismatch');

/**
 * Rows arrive one at a time, so a large CSV is never whole in memory. Column names are unique and each
 * row has one cell per column.
 */
export interface Table {
  columns: readonly string[];
  rows: AsyncIterable<readonly string[]>;
}

/**
 * What every reader produces and every writer accepts, so 12 directions need 4 readers + 4 writers.
 *
 * - `table`: from CSV. Cells are always strings: `001` stays `001`.
 * - `tree`: from JSON, YAML and XML: the whole document. `toTable` is set by a format with its own
 *   rule for which trees are tables (XML); without it the rule is "an array of flat objects".
 */
export type TextDocument =
  | ({ kind: 'table' } & Table)
  | { kind: 'tree'; value: unknown; toTable?: (value: unknown) => Table };

export interface TextReader {
  read(input: Readable): Promise<TextDocument>;
}

export interface TextWriter {
  /** Writes everything and ends `output`. */
  write(document: TextDocument, output: Writable): Promise<void>;
}

/** Deeper nesting is refused: recursive code in any library would run out of stack. */
export const MAX_DEPTH = 100;

/**
 * Records → table (text doc "CSV"): at least one, all with the same keys, and only flat values. Key
 * order may differ; the first record decides the columns.
 *
 * @param cellsOf one record's cells by name. A Map, because an object would move a key like `1` to the
 *   front. Throws for something that is not a record.
 */
export function tableOf(
  records: readonly unknown[],
  cellsOf: (record: unknown) => Map<string, unknown>,
): Table {
  if (records.length === 0) throw mismatch();
  const columns = [...cellsOf(records[0]).keys()];
  // A blank name could not be read back: our own CSV reader refuses such a header.
  if (columns.length === 0 || columns.some((name) => name.trim() === '')) {
    throw mismatch();
  }

  return {
    columns,
    rows: (async function* () {
      for (const record of records) {
        const cells = cellsOf(record);
        if (
          cells.size !== columns.length ||
          !columns.every((name) => cells.has(name))
        ) {
          throw mismatch();
        }
        yield columns.map((name) => toCell(cells.get(name)));
      }
      await Promise.resolve();
    })(),
  };
}

function toCell(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'bigint':
    case 'boolean':
      return String(value);
    default:
      if (value === null) return '';
      throw mismatch(); // nested: writing "[object Object]" would lose the data
  }
}
