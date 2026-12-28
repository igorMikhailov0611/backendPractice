import { stringify } from 'yaml';

import { writeText } from './write-text';
import type { TextWriter } from './text-document';

const OPTIONS = {
  schema: 'core',
  // Also quotes "yes", "no" and "2020-01-01": many programs still read YAML 1.1, where these are not text.
  compat: 'yaml-1.1',
  // No folding of long lines.
  lineWidth: 0,
  // The library writes a `|` block wrongly when the text starts with a line of spaces.
  blockQuote: false,
  // Repeated objects are written out in full, never as `*alias`.
  aliasDuplicateObjects: false,
} as const;

/** → YAML. A table is a list of maps, one row at a time: such lists can simply be joined. */
export const yamlWriter: TextWriter = {
  write(document, output) {
    if (document.kind === 'tree') {
      return writeText([stringify(document.value, OPTIONS)], output);
    }
    const { columns, rows } = document;
    return writeText(
      (async function* () {
        let empty = true;
        for await (const row of rows) {
          empty = false;
          // A Map keeps the column order, whatever the names are.
          yield stringify(
            [new Map(columns.map((name, i) => [name, row[i]]))],
            OPTIONS,
          );
        }
        if (empty) yield '[]\n';
      })(),
      output,
    );
  },
};
