import { PassThrough, Readable } from 'node:stream';
import { text } from 'node:stream/consumers';

import { loadTransformer } from '../engine/transformer-loader';

const HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';

/** The real reader and writer of both formats. */
async function convert(source: string, target: string, input: string) {
  const output = new PassThrough();
  const result = text(output);
  result.catch(() => undefined);
  try {
    await loadTransformer(source, target)!.transform(
      Readable.from([Buffer.from(input)]),
      {},
      output,
    );
  } catch (error) {
    output.destroy();
    throw error;
  }
  return result;
}
const read = async (xml: string): Promise<unknown> =>
  JSON.parse(await convert('xml', 'json', xml));
const write = (value: unknown) => convert('json', 'xml', JSON.stringify(value));

describe('XML → tree', () => {
  it('attributes, text, repeated and nested elements', async () => {
    expect(
      await read(
        '<order id="7"><item sku="a">Pen</item><item>Ink</item><note>x</note><empty/></order>',
      ),
    ).toEqual({
      order: {
        '@id': '7',
        item: [{ '@sku': 'a', '#text': 'Pen' }, 'Ink'],
        note: 'x',
        empty: '',
      },
    });
  });

  it('values stay strings', async () => {
    expect(await read('<a><b>001</b><c>true</c></a>')).toEqual({
      a: { b: '001', c: 'true' },
    });
  });

  it('indentation is dropped, white space that is data is kept', async () => {
    expect(await read('<a>\n  <b> x </b>\n  <c> </c>\n</a>\n')).toEqual({
      a: { b: ' x ', c: ' ' },
    });
    expect(await read('<a>\n hi <b/> you\n</a>')).toEqual({
      a: { '#text': 'hi  you', b: '' },
    });
  });

  it('CDATA, references, comments, instructions, prefixes and a BOM', async () => {
    expect(
      await read(
        `\uFEFF${HEAD}<?x y?><!-- c --><n:a xmlns:n="u">&lt;&#x41;<![CDATA[<b>&]]></n:a>`,
      ),
    ).toEqual({ 'n:a': { '@xmlns:n': 'u', '#text': '<A<b>&' } });
  });

  it('an element named `__proto__` is only a name', async () => {
    const value = (await read('<a><__proto__>1</__proto__></a>')) as {
      a: object;
    };
    expect(Object.entries(value.a)).toEqual([['__proto__', '1']]);
  });

  it.each([
    [
      'XXE: an external entity',
      '<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>',
      'unsafe_content',
    ],
    [
      'a billion laughs',
      '<!DOCTYPE a [<!ENTITY x "lol"><!ENTITY y "&x;&x;">]><a>&y;</a>',
      'unsafe_content',
    ],
    [
      'an external DTD',
      '<!DOCTYPE a SYSTEM "http://127.0.0.1/a.dtd"><a/>',
      'unsafe_content',
    ],
    ['a harmless DOCTYPE', '<!DOCTYPE a><a/>', 'unsafe_content'],
    ['an unknown entity', '<a>&nbsp;</a>', 'invalid_syntax'],
    ['a tag left open', '<a><b></a>', 'invalid_syntax'],
    ['a file that stops early', '<a><b>', 'invalid_syntax'],
    ['two roots', '<a/><b/>', 'invalid_syntax'],
    ['text after the root', '<a/>x', 'invalid_syntax'],
    ['no root', '<!-- only a comment -->', 'invalid_syntax'],
    ['a repeated attribute', '<a x="1" x="2"/>', 'invalid_syntax'],
    ['an attribute without quotes', '<a x=1/>', 'invalid_syntax'],
    ['a control character', '<a>\x01</a>', 'invalid_syntax'],
    [
      'another declared encoding',
      '<?xml version="1.0" encoding="windows-1251"?><a/>',
      'invalid_encoding',
    ],
    [
      'deep nesting',
      '<a>'.repeat(200) + '</a>'.repeat(200),
      'structure_mismatch',
    ],
  ])('%s → refused', async (_name, xml, code) => {
    await expect(read(xml)).rejects.toMatchObject({ code });
  });
});

describe('tree → XML', () => {
  it('uses the same convention', async () => {
    expect(
      await write({
        order: {
          '@id': 7,
          '@paid': true,
          item: [{ '@sku': 'a', '#text': 'Pen' }, 'Ink'],
          note: null,
          total: 1.5,
        },
      }),
    ).toBe(
      `${HEAD}<order id="7" paid="true"><item sku="a">Pen</item><item>Ink</item><note/><total>1.5</total></order>\n`,
    );
  });

  it('special characters read back unchanged', async () => {
    const special = ' <b> & "q" \'s\' ]]> &amp; &#1;\r\n\t\r😀 ';
    const value = {
      a: { '@x': special, '#text': special, b: special, имя: 'x' },
    };
    expect(
      await read(await write({ a: { '@x': special, b: special } })),
    ).toEqual({ a: { '@x': special, b: special } });
    // Next to child elements only the edges of the text are trimmed.
    expect(await read(await write(value))).toEqual({
      a: { ...value.a, '#text': special.trim() },
    });
  });

  it('large integers keep their digits', async () => {
    expect(await convert('yaml', 'xml', 'a: 12345678901234567890')).toBe(
      `${HEAD}<a>12345678901234567890</a>\n`,
    );
  });

  it.each<[string, unknown]>([
    ['a list as the root', [{ a: 1 }]],
    ['a plain value', 'x'],
    ['null', null],
    ['no key', {}],
    ['two keys', { a: 1, b: 2 }],
    ['one key with a list: several roots', { a: [1, 2] }],
    ['an attribute as the root', { '@a': 1 }],
    ['text as the root', { '#text': 1 }],
    ['a name with a space', { a: { 'b c': 1 } }],
    ['a name that starts with a digit', { a: { 1: 1 } }],
    ['a name that would inject markup', { a: { 'b><c/': 1 } }],
    ['an attribute name that would', { a: { '@x="1" y': 1 } }],
    ['a processing instruction as a name', { a: { '?xml': 1 } }],
    ['an empty name', { a: { '': 1 } }],
    ['an empty list', { a: { b: [] } }],
    ['a list in a list', { a: { b: [[1]] } }],
    ['a nested attribute', { a: { '@x': { y: 1 } } }],
    ['nested text', { a: { '#text': [1] } }],
    ['a control character', { a: '\0' }],
    ['a control character in an attribute', { a: { '@x': '\x1b' } }],
    ['half of an emoji', { a: '\ud83d' }],
  ])('%s → structure_mismatch', async (_name, value) => {
    await expect(write(value)).rejects.toMatchObject({
      code: 'structure_mismatch',
    });
  });

  it('a long name repeated many times is refused before it fills memory', async () => {
    await expect(
      write({ a: { ['n'.repeat(100_000)]: Array(100_000).fill(1) } }),
    ).rejects.toMatchObject({ code: 'output_too_large' });
  });
});

describe('CSV ↔ XML', () => {
  it('rows → row → field name, and back, with column order and white space', async () => {
    const csv = '2,1,"a ""b"""\n x ,"","l1\nl2"\n001,<&>,z\n';
    const xml = await convert('csv', 'xml', csv);
    expect(xml).toBe(
      `${HEAD}<rows>\n` +
        '<row><field name="2"> x </field><field name="1"/><field name="a &quot;b&quot;">l1&#xA;l2</field></row>\n' +
        '<row><field name="2">001</field><field name="1">&lt;&amp;&gt;</field><field name="a &quot;b&quot;">z</field></row>\n' +
        '</rows>\n',
    );
    expect(await convert('xml', 'csv', xml)).toBe(csv);
  });

  it('one row with one field is a table too', async () => {
    expect(
      await convert(
        'xml',
        'csv',
        '<rows>\n <row>\n  <field name="a">1</field>\n </row>\n</rows>',
      ),
    ).toBe('a\n1\n');
  });

  const field = '<field name="a">1</field>';
  it.each([
    ['another root', `<data><row>${field}</row></data>`],
    ['no rows', '<rows/>'],
    ['a row without fields', '<rows><row/></rows>'],
    ['another element in rows', `<rows><row>${field}</row><x/></rows>`],
    ['another element in a row', `<rows><row>${field}<x/></row></rows>`],
    ['an attribute on a row', `<rows><row id="1">${field}</row></rows>`],
    ['text in a row', `<rows><row>x${field}</row></rows>`],
    ['a field without a name', '<rows><row><field>1</field></row></rows>'],
    ['a blank name', '<rows><row><field name=" ">1</field></row></rows>'],
    [
      'an extra attribute',
      '<rows><row><field name="a" x="1">1</field></row></rows>',
    ],
    [
      'a nested element',
      '<rows><row><field name="a"><b/></field></row></rows>',
    ],
    ['the same field twice', `<rows><row>${field}${field}</row></rows>`],
    [
      'rows with different fields',
      `<rows><row>${field}</row><row><field name="b">1</field></row></rows>`,
    ],
  ])('%s → structure_mismatch', async (_name, xml) => {
    await expect(convert('xml', 'csv', xml)).rejects.toMatchObject({
      code: 'structure_mismatch',
    });
  });

  it('JSON that only looks like the XML table is not one', async () => {
    const json = JSON.stringify(await read(`<rows><row>${field}</row></rows>`));
    await expect(convert('json', 'csv', json)).rejects.toMatchObject({
      code: 'structure_mismatch',
    });
  });

  it('a control character in a cell → structure_mismatch', async () => {
    await expect(convert('csv', 'xml', 'a\n\x01\n')).rejects.toMatchObject({
      code: 'structure_mismatch',
    });
  });
});
