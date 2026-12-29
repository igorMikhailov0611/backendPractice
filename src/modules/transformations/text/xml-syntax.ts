import { type SaxesOptions, SaxesParser } from 'saxes';

import { TransformFailure } from '../transformer';

/**
 * The parser for every XML-based upload, data files and SVG alike.
 *
 * XXE is impossible here. `saxes` never opens a file or URL and knows only the five built-in entities.
 * Any DOCTYPE is refused as well, although we would not use it: nothing good comes with one.
 *
 * `saxes` reports elements as it meets them (like DOM events, without a DOM) and checks well-formedness
 * fully: one root, matching tags, no repeated attributes.
 */
export function strictXmlParser<O extends SaxesOptions>(
  options?: O,
): SaxesParser<O> {
  const parser = new SaxesParser<O>(options);
  parser.on('error', () => {
    // Its message quotes the file.
    throw new TransformFailure('invalid_syntax');
  });
  parser.on('doctype', () => {
    throw new TransformFailure('unsafe_content');
  });
  parser.on('xmldecl', ({ encoding }) => {
    // The bytes were read as UTF-8. A file that says otherwise would give wrong letters.
    if (encoding && !/^(utf-8|us-ascii)$/i.test(encoding)) {
      throw new TransformFailure('invalid_encoding');
    }
  });
  return parser;
}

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
export const escapeXml = (value: unknown): string =>
  String(value).replace(/[&<>"\r\n\t]/g, (char) => REFERENCES[char]);
