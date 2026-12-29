import type { SaxesAttributeNS } from 'saxes';

import { TransformFailure } from '../transformer';

/** What an SVG may not contain (image doc 1.3.3). Refused, not removed: the client must know. */

const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';

const FORBIDDEN_ELEMENTS = new Set(['script', 'foreignobject']);

/** `url(#id)`, with or without quotes: a reference inside the same file. */
const LOCAL_URL = /url\s*\(\s*(["']?)#[^"'()\\\s]+\1\s*\)/gi;
const ANY_URL = /url\s*\(/i;
/** The CSS functions that load a file without the word `url`. */
const IMAGE_FUNCTION = /(?:image|image-set|cross-fade|src)\s*\(/i;
/** `%` is out: a renderer may decode `#%61` to `#a`, and we would have followed another reference. */
const LOCAL_HREF = /^#[^\s%]+$/;

const unsafe = () => new TransformFailure('unsafe_content');

/** `on…` = an event handler; `href` = a reference. */
const isActive = (name: string) => /^(?:on|href$)/i.test(name);

/** By local name in ANY namespace: `<x:script>` is as much a script as `<script>`. */
export function assertSafeElement(local: string): void {
  if (FORBIDDEN_ELEMENTS.has(local.toLowerCase())) throw unsafe();
}

export function assertSafeAttribute(attribute: SaxesAttributeNS): void {
  const { local, uri, value } = attribute;

  if (isActive(local)) {
    const isLocalReference =
      local.toLowerCase() === 'href' && LOCAL_HREF.test(value.trim());
    if (!isLocalReference) throw unsafe();
  }
  // `xml:base` would turn every `#id` into a reference to another file.
  if (uri === XML_NAMESPACE && local === 'base') throw unsafe();
  // An animation that writes the forbidden attribute later: <set attributeName="href" to="https:…"/>.
  if (
    local === 'attributeName' &&
    isActive(value.trim().split(':').at(-1) ?? '')
  ) {
    throw unsafe();
  }

  // Attributes with a prefix are private data of an editor. They are not copied, so not CSS either.
  if (uri !== '') return;
  if (local === 'style') assertSafeCss(value);
  // Most others can be CSS as well: fill="url(…)", mask, filter, cursor…
  else assertLocalUrls(value);
}

/** A `<style>` element or a `style` attribute. Pass the WHOLE text: `@im` + `port` arrive in pieces. */
export function assertSafeCss(css: string): void {
  if (/@import/i.test(css) || IMAGE_FUNCTION.test(css)) throw unsafe();
  assertLocalUrls(css);
}

function assertLocalUrls(value: string): void {
  // A CSS escape can spell any word: `\75rl(` is `url(`. Refused, not decoded: decoding must match the
  // renderer's exactly, and drawings hardly ever need one.
  if (value.includes('\\')) throw unsafe();
  // Remove the good ones; whatever `url(` is left, even an unclosed one, is not.
  if (ANY_URL.test(value.replace(LOCAL_URL, ' '))) throw unsafe();
}
