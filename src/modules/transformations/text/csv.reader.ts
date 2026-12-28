import { Readable, pipeline } from 'node:stream';

import { CsvError, parse } from 'csv-parse';

import { TransformFailure } from '../transformer';
import { decodeText } from './decode-text';
import type { TextDocument, TextReader } from './text-document';

const invalid = () => new TransformFailure('invalid_syntax');

/**
 * CSV → table (text doc "CSV"): a required first row of non-empty, unique names, then rows with exactly
 * as many cells. `csv-parse` does the parsing (quotes, line breaks in cells); its strict defaults
 * already refuse uneven rows and broken quotes. No `cast`: nothing guesses that `001` is a number.
 *
 * Rows as arrays, not `columns: true` objects: an object would reorder columns named `1` or `2`, and
 * could not hold one named `__proto__`.
 */
export const csvReader: TextReader = {
  async read(input): Promise<TextDocument> {
    // The callback form of `pipeline`: a decoding error destroys the parser with that same error, and
    // the loop below receives it. Nothing to do in the callback itself.
    const parser = pipeline(
      Readable.from(decodeText(input)),
      parse({ skip_empty_lines: true }),
      () => undefined,
    );
    const records = readRecords(parser as AsyncIterable<string[]>);

    const header = await records.next();
    if (header.done) throw invalid(); // no first row at all
    const columns = header.value;
    if (
      columns.some((name) => name.trim() === '') ||
      new Set(columns).size !== columns.length
    ) {
      throw invalid();
    }
    // The same iterator goes on from the second record.
    return { kind: 'table', columns, rows: records };
  },
};

async function* readRecords(
  parser: AsyncIterable<string[]>,
): AsyncGenerator<string[]> {
  try {
    yield* parser;
  } catch (error) {
    throw error instanceof CsvError ? invalid() : error;
  }
}
