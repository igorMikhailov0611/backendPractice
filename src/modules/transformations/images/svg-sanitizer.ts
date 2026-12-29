import type { Readable } from 'node:stream';

import type { SaxesAttributeNS } from 'saxes';

import { decodeText } from '../text/decode-text';
import { escapeXml, strictXmlParser } from '../text/xml-syntax';
import { TransformFailure } from '../transformer';
import {
  assertBoundedExpansion,
  SVG_MAX_DEPTH,
  SVG_MAX_ELEMENTS,
  type SvgNode,
} from './svg-expansion';
import {
  assertSafeAttribute,
  assertSafeCss,
  assertSafeElement,
} from './svg-rules';

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const XLINK_NAMESPACE = 'http://www.w3.org/1999/xlink';
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';

/** An element that is still open. `node` is missing when it is checked but not copied. */
interface OpenElement {
  local: string;
  node?: SvgNode;
  /** Only for `<style>`: its text so far. */
  css?: string;
}

const unsafe = () => new TransformFailure('unsafe_content');

/**
 * Untrusted SVG → a new, safe SVG (image doc 1.3.3). Runs in the child process only.
 *
 * WHY a new file: a check of the original would trust that the renderer reads it exactly as we did. Here
 * the renderer only ever sees what this function wrote, from what it understood.
 *
 * EVERYTHING is checked. Copied are only elements of the SVG namespace with their plain attributes.
 * Left out: comments, processing instructions, and the private data of editors such as Inkscape.
 *
 * @param adjustRoot may change the attributes of the outermost `<svg>` before they are written.
 */
export async function sanitizeSvg(
  input: Readable,
  adjustRoot?: (attributes: Map<string, string>) => void,
): Promise<string> {
  const parser = strictXmlParser({ xmlns: true });
  const written: string[] = [];
  const open: OpenElement[] = [];
  const byId = new Map<string, SvgNode>();
  let root: SvgNode | undefined;
  let count = 0;

  parser.on('processinginstruction', ({ target }) => {
    if (target.toLowerCase() === 'xml-stylesheet') throw unsafe();
  });

  parser.on('opentag', (tag) => {
    const parent = open.at(-1);
    const isSvg = tag.uri === SVG_NAMESPACE;
    if (!parent && !(isSvg && tag.local === 'svg')) {
      // Well-formed XML, but some other document.
      throw new TransformFailure('content_mismatch');
    }
    if (++count > SVG_MAX_ELEMENTS || open.length >= SVG_MAX_DEPTH) {
      throw unsafe();
    }
    // CSS cut in two by an element: parsers disagree on what the text is then.
    if (parent?.css !== undefined) throw unsafe();
    assertSafeElement(tag.local);
    const attributes = Object.values(tag.attributes);
    attributes.forEach(assertSafeAttribute);

    const element: OpenElement = { local: tag.local };
    if (tag.local.toLowerCase() === 'style') element.css = '';
    open.push(element);
    // A left-out element takes its whole content with it.
    if (!isSvg || (parent && !parent.node)) return;

    const node: SvgNode = { children: [] };
    element.node = node;
    if (parent?.node) parent.node.children.push(node);
    else root = node;

    const kept = keptAttributes(attributes);
    const id = kept.get('id');
    if (id !== undefined) {
      // Of a repeated id only the first stays, so a reference has one meaning for us and the renderer.
      if (byId.has(id)) kept.delete('id');
      else byId.set(id, node);
    }
    if (tag.local === 'use') node.copies = kept.get('href')?.slice(1);
    if (!parent) adjustRoot?.(kept);

    written.push(`<${tag.local}`);
    if (!parent) written.push(` xmlns="${SVG_NAMESPACE}"`);
    // One by one: `push(...list)` overflows the stack when a hostile file has 500,000 attributes.
    for (const [name, value] of kept) {
      written.push(` ${name}="${escapeXml(value)}"`);
    }
    written.push('>');
  });

  const addText = (text: string) => {
    const element = open.at(-1);
    if (!element) return; // white space around the root
    if (element.css !== undefined) element.css += text;
    else if (element.node) written.push(escapeXml(text));
  };
  parser.on('text', addText);
  parser.on('cdata', addText);

  parser.on('closetag', () => {
    const { local, node, css } = open.pop()!;
    if (css !== undefined) assertSafeCss(css);
    if (node) written.push(escapeXml(css ?? ''), `</${local}>`);
  });

  for await (const text of decodeText(input)) parser.write(text);
  parser.close();

  assertBoundedExpansion(root!, byId); // `close` fails without a root
  return written.join('');
}

/** What is copied, by its name in the new file: no prefixes except `xml:space`. */
function keptAttributes(
  attributes: readonly SaxesAttributeNS[],
): Map<string, string> {
  const kept = new Map<string, string>();
  for (const { uri, local, value } of attributes) {
    if (uri === '') kept.set(local, local === 'href' ? value.trim() : value);
    else if (uri === XML_NAMESPACE && local === 'space') {
      kept.set('xml:space', value);
    }
  }
  // `xlink:href` is the old spelling of `href`; the new one wins when both are there.
  const old = attributes.find(
    ({ uri, local }) => uri === XLINK_NAMESPACE && local === 'href',
  );
  if (old && !kept.has('href')) kept.set('href', old.value.trim());
  return kept;
}
