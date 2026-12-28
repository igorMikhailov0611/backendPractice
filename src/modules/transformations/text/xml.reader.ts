import { SaxesParser } from 'saxes';

import { TransformFailure } from '../transformer';
import { decodeText } from './decode-text';
import { MAX_DEPTH, type TextReader } from './text-document';
import { xmlToTable } from './xml-table';

/** An element that is still open. */
interface OpenElement {
  name: string;
  attributes: Record<string, string>;
  /** By name: repeated elements end up in one list. */
  children: Map<string, unknown[]>;
  text: string;
}

/**
 * XML → tree (text doc "XML"): `<a x="1">t<b/><b/></a>` → `{a: {"@x": "1", "#text": "t", b: ["", ""]}}`.
 * All values stay strings, as in CSV: XML itself has no numbers.
 *
 * XXE is impossible here. `saxes` never opens a file or URL and knows only the five built-in entities.
 * Any DOCTYPE is refused as well, although we would not use it: it has no place in a data file.
 *
 * `saxes` reports elements as it meets them (like DOM events, without a DOM); this only assembles the
 * tree. It checks well-formedness fully: one root, matching tags, no repeated attributes.
 *
 * Lost: comments, processing instructions, and the position of text between child elements.
 */
export const xmlReader: TextReader = {
  async read(input) {
    const parser = new SaxesParser();
    const open: OpenElement[] = [];
    let root: Record<string, unknown> = {};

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

    parser.on('opentag', ({ name, attributes }) => {
      if (open.length > MAX_DEPTH) {
        throw new TransformFailure('structure_mismatch');
      }
      open.push({
        name,
        attributes: attributes as Record<string, string>,
        children: new Map(),
        text: '',
      });
    });
    const addText = (text: string) => {
      // Outside the root there is only white space.
      const element = open.at(-1);
      if (element) element.text += text;
    };
    parser.on('text', addText);
    parser.on('cdata', addText);
    parser.on('closetag', () => {
      const element = open.pop()!;
      const value = toValue(element);
      const parent = open.at(-1);
      if (!parent) {
        root = Object.fromEntries([[element.name, value]]);
        return;
      }
      const same = parent.children.get(element.name);
      if (same) same.push(value);
      else parent.children.set(element.name, [value]);
    });

    for await (const text of decodeText(input)) parser.write(text);
    parser.close(); // an element left open, or no root at all, fails here
    return { kind: 'tree', value: root, toTable: xmlToTable };
  },
};

/** Text alone → a string; otherwise an object. `@` and `#` cannot start a name, so nothing collides. */
function toValue({ attributes, children, text }: OpenElement): unknown {
  // Next to child elements, white space at the edges is only indentation. Elsewhere it is data.
  const content = children.size > 0 ? text.trim() : text;
  const names = Object.keys(attributes);
  if (names.length === 0 && children.size === 0) return content;

  // `fromEntries`, not `object[key] = …`, which would lose an element named `__proto__`.
  return Object.fromEntries([
    ...names.map((name) => [`@${name}`, attributes[name]] as const),
    ...(content === '' ? [] : [['#text', content] as const]),
    ...[...children].map(
      ([name, values]) =>
        [name, values.length === 1 ? values[0] : values] as const,
    ),
  ]);
}
