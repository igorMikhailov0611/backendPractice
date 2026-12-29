import { Readable } from 'node:stream';

import { pngOf } from '@/modules/users/photo/photo-fixtures';

import { SVG_MAX_ELEMENTS } from './svg-expansion';
import { sanitizeSvg } from './svg-sanitizer';

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';

const clean = (source: string | Buffer) =>
  sanitizeSvg(Readable.from([Buffer.from(source as string)]));
/** `content` inside a valid root element. */
const inSvg = (content: string) => `<svg ${NS} ${XLINK}>${content}</svg>`;
const body = async (content: string) =>
  (await clean(inSvg(content))).slice(`<svg ${NS}>`.length, -'</svg>'.length);

const failsWith = (code: string) => ({ code }) as unknown as Error;

describe('sanitizeSvg: what is kept', () => {
  it('shapes, attributes, text and the size of the root', async () => {
    const source = `<svg ${NS} width="10" viewBox="0 0 10 10"><g fill="red"><path d="M0 0L9 9"></path></g><text>a &amp; b &lt;c&gt;</text></svg>`;
    expect(await clean(source)).toBe(source);
  });

  it('local references; xlink:href becomes href', async () => {
    expect(
      await body(
        '<g id="a"/><use xlink:href=" #a "/><use href="#a" xlink:href="#b"/>',
      ),
    ).toBe('<g id="a"></g><use href="#a"></use><use href="#a"></use>');
  });

  it.each([
    '<rect fill="url(#g)"></rect>',
    `<rect fill="url( '#g' ) red"></rect>`,
    '<rect style="fill:url(#g);mask:url(#m)"></rect>',
    '<style>.a{fill:url(#g)}</style>',
    '<style>@media print{.a&gt;.b{fill:red}}</style>',
  ])('safe CSS: %s', async (content) => {
    expect(await body(content)).toBe(content);
  });

  it('CSS in CDATA', async () => {
    expect(await body('<style><![CDATA[a>b{fill:red}]]></style>')).toBe(
      '<style>a&gt;b{fill:red}</style>',
    );
  });

  it('a prefix for the SVG namespace itself is removed', async () => {
    expect(
      await clean(
        '<s:svg xmlns:s="http://www.w3.org/2000/svg"><s:rect width="1"/></s:svg>',
      ),
    ).toBe(`<svg ${NS}><rect width="1"></rect></svg>`);
  });

  it('text cannot become markup', async () => {
    expect(
      await body(
        '<text x="&quot;&gt;">&lt;script&gt;<![CDATA[<script>]]></text>',
      ),
    ).toBe('<text x="&quot;&gt;">&lt;script&gt;&lt;script&gt;</text>');
  });

  it('editor data, comments and instructions are left out', async () => {
    expect(
      await body(
        '<!-- c --><?php x?><i:view xmlns:i="urn:i" zoom="1">t<rect/></i:view><g i:label="C:\\x" xmlns:i="urn:i" xml:space="preserve"/>',
      ),
    ).toBe('<g xml:space="preserve"></g>');
  });

  it('of a repeated id only the first stays', async () => {
    expect(await body('<g id="a"/><g id="a"/>')).toBe('<g id="a"></g><g></g>');
  });

  it('a result can be cleaned again without a change', async () => {
    const once = await clean(
      inSvg('<text x="&#10;">a\r\nb\t</text><style>a&gt;b{}</style>'),
    );
    expect(await clean(once)).toBe(once);
  });
});

describe('sanitizeSvg: forbidden constructs → unsafe_content', () => {
  it.each([
    ['a DOCTYPE', `<!DOCTYPE svg><svg ${NS}/>`],
    [
      'an external entity (XXE)',
      `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg ${NS}><text>&x;</text></svg>`,
    ],
    [
      'an external stylesheet',
      `<?xml-stylesheet href="https://evil.test/a.css"?><svg ${NS}/>`,
    ],
    ['an event handler on the root', `<svg ${NS} onload="alert(1)"/>`],
  ])('%s', async (_name, source) => {
    await expect(clean(source)).rejects.toMatchObject(
      failsWith('unsafe_content'),
    );
  });

  it.each([
    ['script', '<script>alert(1)</script>'],
    ['an empty script', '<script/>'],
    ['script, other case', '<SCRIPT/>'],
    [
      'script behind a prefix',
      '<x:script xmlns:x="http://www.w3.org/2000/svg"/>',
    ],
    [
      'an HTML script inside editor data',
      '<i:a xmlns:i="urn:i"><h:script xmlns:h="http://www.w3.org/1999/xhtml"/></i:a>',
    ],
    ['foreignObject', '<foreignObject/>'],
    ['an event handler', '<rect onclick="alert(1)"/>'],
    ['an event handler, other case', '<rect OnClick="alert(1)"/>'],
    ['an https image', '<image href="https://evil.test/a.png"/>'],
    ['an https image, xlink', '<image xlink:href="https://evil.test/a.png"/>'],
    [
      'xlink behind another prefix',
      '<image y:href="https://evil.test/" xmlns:y="http://www.w3.org/1999/xlink"/>',
    ],
    ['a file', '<image href="file:///etc/passwd"/>'],
    ['a relative path', '<image href="a.png"/>'],
    ['an embedded image', '<image href="data:image/png;base64,AAAA"/>'],
    ['a javascript link', '<a href="javascript:alert(1)"/>'],
    ['use of another file', '<use href="other.svg#a"/>'],
    [
      'an unsafe xlink:href next to a safe href',
      '<use href="#a" xlink:href="https://evil.test/#a"/>',
    ],
    ['an encoded reference', '<use href="#%61"/>'],
    ['xml:base', '<g xml:base="https://evil.test/"/>'],
    [
      'an animated href',
      '<set attributeName="xlink:href" to="https://e.test"/>',
    ],
    ['an animated handler', '<set attributeName="onclick" to="alert(1)"/>'],
    [
      'an external url() in an attribute',
      '<rect fill="url(https://e.test#a)"/>',
    ],
    ['url() in capitals', '<rect fill="URL(https://e.test#a)"/>'],
    ['url() with quotes', `<rect mask="url('https://e.test#a')"/>`],
    ['url() written with a reference', '<rect fill="&#117;rl(//e.test)"/>'],
    ['url() that never ends', '<rect fill="url(https://e.test"/>'],
    [
      'a safe url() before an unsafe one',
      '<rect style="fill:url(#a);mask:url(//e.test)"/>',
    ],
    ['a CSS escape', '<rect fill="\\75rl(https://e.test)"/>'],
    ['a font from outside', '<style>@font-face{src:url(//e.test/f)}</style>'],
    ['@import', '<style>@import "https://e.test/a.css";</style>'],
    ['@IMPORT', '<style>@IMPORT "https://e.test/a.css";</style>'],
    ['an escaped @import', '<style>@\\69mport "//e.test";</style>'],
    ['@import cut by a comment', '<style>@im<!-- -->port "//e.test";</style>'],
    ['@import cut by CDATA', '<style>@im<![CDATA[port "//e.test";]]></style>'],
    ['@import cut by an element', '<style>@im<g/>port "//e.test";</style>'],
    ['image-set()', '<style>a{mask:image-set("//e.test" 1x)}</style>'],
  ])('%s', async (_name, content) => {
    await expect(clean(inSvg(content))).rejects.toMatchObject(
      failsWith('unsafe_content'),
    );
  });
});

describe('sanitizeSvg: too much to draw → unsafe_content', () => {
  const refused = (content: string) =>
    expect(clean(inSvg(content))).rejects.toMatchObject(
      failsWith('unsafe_content'),
    );

  it('too many elements', () => refused('<g/>'.repeat(SVG_MAX_ELEMENTS)));

  it('nesting too deep', () => refused('<g>'.repeat(300) + '</g>'.repeat(300)));

  it('billion laughs with <use>', () => {
    const levels = Array.from(
      { length: 9 },
      (_, i) => `<g id="l${i + 1}">${`<use href="#l${i}"/>`.repeat(10)}</g>`,
    );
    return refused(`<g id="l0"/>${levels.join('')}`);
  });

  it('the same bomb hidden behind a repeated id is defused', async () => {
    // Only the first `a` can be referenced, for us and for the renderer.
    const result = await body(
      '<g id="a"/><g id="a"><rect/></g><use href="#a"/>',
    );
    expect(result.match(/id="a"/g)).toHaveLength(1);
  });

  it('a long chain of <use>, in either order', async () => {
    const chain = Array.from(
      { length: 300 },
      (_, i) => `<g id="c${i + 1}"><use href="#c${i}"/></g>`,
    );
    await refused(`<g id="c0"/>${chain.join('')}`);
    await refused(`${chain.reverse().join('')}<g id="c0"/>`);
  });

  it.each([
    ['itself', '<use id="a" href="#a"/>'],
    ['its own parent', '<g id="a"><use href="#a"/></g>'],
    [
      'a circle of two',
      '<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>',
    ],
  ])('<use> of %s', (_name, content) => refused(content));

  it('ordinary reuse and a missing target are fine', async () => {
    const icons = '<use href="#i"></use>'.repeat(1000);
    const source = `<g id="i"><path d="M0 0"></path></g>${icons}<use href="#none"></use>`;
    expect(await body(source)).toBe(source);
  });

  it('half a million attributes do not overflow the stack', async () => {
    const names = Array.from({ length: 500_000 }, (_, i) => `a${i}="1"`);
    const result = await body(`<g ${names.join(' ')}/>`);
    expect(result).toContain('a499999="1"');
  });

  it('hostile white space does not slow the CSS check down', async () => {
    const started = performance.now();
    await refused(`<rect fill="url(${' '.repeat(1_000_000)}x"/>`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('sanitizeSvg: not an SVG', () => {
  it.each<[string, string, string | Buffer]>([
    ['another XML document', 'content_mismatch', '<html><svg/></html>'],
    ['svg without its namespace', 'content_mismatch', '<svg/>'],
    ['broken XML', 'invalid_syntax', `<svg ${NS}><g></svg>`],
    ['an unknown prefix', 'invalid_syntax', inSvg('<x:g/>')],
    ['an unknown entity', 'invalid_syntax', inSvg('&nbsp;')],
    ['plain text', 'invalid_syntax', 'hello'],
    ['nothing', 'invalid_syntax', ' '],
    [
      'another encoding',
      'invalid_encoding',
      `<?xml version="1.0" encoding="latin1"?><svg ${NS}/>`,
    ],
  ])('%s → %s', async (_name, code, source) => {
    await expect(clean(source)).rejects.toMatchObject(failsWith(code));
  });

  it('a PNG named .svg → content_mismatch', async () => {
    await expect(clean(await pngOf(8, 8))).rejects.toMatchObject(
      failsWith('content_mismatch'),
    );
  });
});
