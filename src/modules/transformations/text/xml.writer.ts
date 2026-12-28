import { XMLBuilder } from 'fast-xml-parser';

import { TransformFailure } from '../transformer';
import type { TextWriter } from './text-document';
import { writeText } from './write-text';

const mismatch = () => new TransformFailure('structure_mismatch');

const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';

const REFERENCES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  '\r': '&#xD;',
  '\n': '&#xA;',
  '\t': '&#x9;',
};

/**
 * Text can never become markup. Line breaks and tabs are written as references too, or they would
 * change: a parser turns raw ones in attributes into spaces, and a raw \r into \n.
 */
const escape = (value: unknown): string =>
  String(value).replace(/[&<>"\r\n\t]/g, (char) => REFERENCES[char]);

/** Same convention as the reader: `@name` = attribute, `#text` = text, a list = repeated elements. */
const builder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  textNodeName: '#text',
  // Otherwise x="true" is shortened to a bare `x`, which is HTML, not XML.
  suppressBooleanAttributes: false,
  suppressEmptyNode: true,
  // `escape` replaces the built-in escaping, which leaves line breaks alone.
  processEntities: false,
  tagValueProcessor: (_name, value) => escape(value),
  attributeValueProcessor: (_name, value) => escape(value),
});

/** `Name` from the XML 1.0 specification. */
const START =
  ':A-Z_a-z\\u{C0}-\\u{D6}\\u{D8}-\\u{F6}\\u{F8}-\\u{2FF}\\u{370}-\\u{37D}\\u{37F}-\\u{1FFF}' +
  '\\u{200C}\\u{200D}\\u{2070}-\\u{218F}\\u{2C00}-\\u{2FEF}\\u{3001}-\\u{D7FF}\\u{F900}-\\u{FDCF}' +
  '\\u{FDF0}-\\u{FFFD}\\u{10000}-\\u{EFFFF}';
// The rule fears a half-matched emoji; these are ranges of single characters, exactly as specified.
const NAME = new RegExp(
  // eslint-disable-next-line no-misleading-character-class
  `^[${START}][${START}\\-.0-9\\u{B7}\\u{300}-\\u{36F}\\u{203F}\\u{2040}]*$`,
  'u',
);
/** Characters XML 1.0 cannot hold, not even as `&#1;`. Includes half of an emoji. */
const FORBIDDEN =
  /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u;

/** More than any configured output limit is likely to be; see TreeCheck. */
const MAX_BUILT_SIZE = 100 * 1024 * 1024;

/**
 * → XML. The library does the writing. It does not check its input, so everything XML cannot express is
 * refused first: it would come out as broken XML, or vanish.
 */
export const xmlWriter: TextWriter = {
  write(document, output) {
    if (document.kind === 'tree') {
      new TreeCheck().root(document.value);
      return writeText(
        [DECLARATION, builder.build(document.value), '\n'],
        output,
      );
    }

    // <rows><row><field name="column">value</field>…, one row at a time (text doc "CSV").
    const { columns, rows } = document;
    columns.forEach(assertText);
    return writeText(
      (async function* () {
        yield `${DECLARATION}<rows>\n`;
        for await (const row of rows) {
          row.forEach(assertText);
          const field = columns.map((name, i) => ({
            '@name': name,
            '#text': row[i],
          }));
          yield `${builder.build({ row: { field } })}\n`;
        }
        yield '</rows>\n';
      })(),
      output,
    );
  },
};

function assertText(text: string): void {
  if (FORBIDDEN.test(text)) throw mismatch();
}

/**
 * Can this tree be XML? Also adds up the size: a list repeats its element's name for every item, so
 * 1 MB of name and 1 MB of items would make terabytes, all in memory.
 */
class TreeCheck {
  private size = 0;

  /** XML has exactly one root element: an object with one key (decided in the plan). */
  root(value: unknown): void {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw mismatch();
    }
    const entries = Object.entries(value);
    if (entries.length !== 1 || Array.isArray(entries[0][1])) throw mismatch();
    this.element(...entries[0]);
  }

  private element(name: string, value: unknown): void {
    if (!NAME.test(name)) throw mismatch();
    this.add(2 * name.length + 5); // <name></name>

    if (typeof value !== 'object' || value === null) return this.plain(value);
    for (const [key, child] of Object.entries(value)) {
      if (key === '#text') {
        this.plain(child);
      } else if (key.startsWith('@')) {
        if (!NAME.test(key.slice(1))) throw mismatch();
        this.add(key.length + 4);
        this.plain(child);
      } else if (Array.isArray(child)) {
        // XML has no empty list, and no list directly in a list.
        if (child.length === 0) throw mismatch();
        for (const item of child as unknown[]) {
          if (Array.isArray(item)) throw mismatch();
          this.element(key, item);
        }
      } else {
        this.element(key, child);
      }
    }
  }

  /** Text or an attribute. `null` becomes empty, as in CSV. */
  private plain(value: unknown): void {
    if (value === null) return;
    if (typeof value === 'object') throw mismatch();
    const text = String(value as string | number | bigint | boolean);
    assertText(text);
    this.add(text.length);
  }

  private add(size: number): void {
    this.size += size;
    if (this.size > MAX_BUILT_SIZE) {
      throw new TransformFailure('output_too_large');
    }
  }
}
