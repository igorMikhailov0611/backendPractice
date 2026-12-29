import { Readable, Writable } from 'node:stream';

import { IMAGE_DIRECTIONS } from '../images/image-formats';
import { TEXT_DIRECTIONS } from '../text/text-formats';
import { loadTransformer } from './transformer-loader';

/** Runs a real reader + writer pair on text, in this process. */
async function convert(
  source: string,
  target: string,
  input: string,
): Promise<string> {
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  await loadTransformer(source, target)!.transform(
    Readable.from([Buffer.from(input)]),
    {},
    output,
  );
  return Buffer.concat(chunks).toString();
}
const csvToJson = (input: string) => convert('csv', 'json', input);
const jsonToCsv = (input: string) => convert('json', 'csv', input);

const failsWith = (code: string) => ({ code }) as unknown as Error;

describe('loadTransformer', () => {
  it.each(
    [...TEXT_DIRECTIONS, ...IMAGE_DIRECTIONS].map(({ source, target }) => [
      source,
      target,
    ]),
  )('%s → %s, offered by the API, has a converter', (source, target) => {
    expect(loadTransformer(source, target)).toEqual({
      transform: expect.any(Function) as unknown,
    });
  });

  it('an unknown format has none', () => {
    expect(loadTransformer('exe', 'json')).toBeUndefined();
    expect(loadTransformer('csv', 'exe')).toBeUndefined();
    expect(loadTransformer('png', 'svg')).toBeUndefined();
    expect(loadTransformer('png', 'json')).toBeUndefined();
  });
});

describe('CSV → JSON', () => {
  it('rows become objects, values stay strings', async () => {
    expect(await csvToJson('name,code,ok\nAnn,001,true\nBob,1.50,\n')).toBe(
      '[{"name":"Ann","code":"001","ok":"true"},{"name":"Bob","code":"1.50","ok":""}]',
    );
  });

  it('quotes, commas, line breaks, CRLF, blank lines and spaces', async () => {
    expect(
      JSON.parse(
        await csvToJson('a,b\r\n"x,1","say ""hi""\nthere"\r\n\r\n y ,""\r\n'),
      ),
    ).toEqual([
      { a: 'x,1', b: 'say "hi"\nthere' },
      { a: ' y ', b: '' },
    ]);
  });

  it('keeps column order and names that are special in JavaScript', async () => {
    expect(await csvToJson('b,2,1,__proto__\nw,x,y,z\n')).toBe(
      '[{"b":"w","2":"x","1":"y","__proto__":"z"}]',
    );
  });

  it('only a header → an empty array', async () => {
    expect(await csvToJson('a,b\n')).toBe('[]');
  });

  it('many rows, more than one write', async () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => `${i},value ${i}`);
    const result = JSON.parse(
      await csvToJson(`id,v\n${rows.join('\n')}`),
    ) as unknown[];
    expect(result).toHaveLength(20_000);
    expect(result[19_999]).toEqual({ id: '19999', v: 'value 19999' });
  });

  it.each([
    ['no rows at all', '\n\n'],
    ['an empty column name', 'a,,c\n1,2,3'],
    ['a blank column name', 'a, \n1,2'],
    ['a repeated column name', 'a,b,a\n1,2,3'],
    ['a short row', 'a,b\n1'],
    ['a long row', 'a,b\n1,2\n1,2,3'],
    ['an unclosed quote', 'a,b\n1,"2'],
    ['a quote in the middle of a value', 'a,b\n1,x"2"'],
  ])('%s → invalid_syntax', async (_name, input) => {
    await expect(csvToJson(input)).rejects.toMatchObject(
      failsWith('invalid_syntax'),
    );
  });

  it('a decoding error keeps its own code through the parser', async () => {
    await expect(csvToJson('a,b\n1,\0')).rejects.toMatchObject(
      failsWith('content_mismatch'),
    );
  });
});

describe('JSON → CSV', () => {
  it('flat objects → rows; null → empty; key order may differ', async () => {
    expect(
      await jsonToCsv(
        '[{"name":"Ann","age":5,"ok":true},{"ok":null,"age":1.5,"name":"x,y"}]',
      ),
    ).toBe('name,age,ok\nAnn,5,true\n"x,y",1.5,""\n');
  });

  it('an integer beyond the safe range keeps its digits', async () => {
    expect(await jsonToCsv('[{"id":12345678901234567890}]')).toBe(
      'id\n12345678901234567890\n',
    );
  });

  it('CSV → JSON → CSV → JSON gives the same data', async () => {
    const json = JSON.stringify([
      { a: '', b: 'x\ny' },
      { a: '\r', b: '"' },
      { a: ' ', b: '\uFEFF' },
    ]);
    expect(await csvToJson(await jsonToCsv(json))).toBe(json);
    // One column: an empty cell must not turn into a skipped blank line.
    expect(await csvToJson(await jsonToCsv('[{"a":""}]'))).toBe('[{"a":""}]');
  });

  it.each([
    ['an object', '{"a":1}'],
    ['a plain value', '5'],
    ['an empty array', '[]'],
    ['an array of values', '[1,2]'],
    ['objects without keys', '[{}]'],
    ['a blank key', '[{" ":1}]'],
    ['a nested object', '[{"a":{"b":1}}]'],
    ['a nested array', '[{"a":[1]}]'],
    ['a missing key', '[{"a":1,"b":2},{"a":1}]'],
    ['another key', '[{"a":1},{"b":1}]'],
    ['an extra key', '[{"a":1},{"a":1,"b":2}]'],
    ['a key only the prototype has', '[{"toString":1},{"a":1}]'],
    ['a row that is not an object', '[{"a":1},null]'],
    ['a number JS cannot hold', '[{"a":1e400}]'],
    ['half of an emoji', '[{"a":"\\ud83d"}]'],
    ['too deep nesting', '['.repeat(200) + ']'.repeat(200)],
  ])('%s → structure_mismatch', async (_name, input) => {
    await expect(jsonToCsv(input)).rejects.toMatchObject(
      failsWith('structure_mismatch'),
    );
  });

  it.each([
    ['broken JSON', '[{"a":1}'],
    ['NaN', '[{"a":NaN}]'],
    ['a comment', '[{"a":1}] // end'],
    ['text after the value', '[{"a":1}] x'],
    ['a repeated key', '[{"a":1,"a":2}]'],
    [
      'nesting that overflows the stack',
      '['.repeat(1_000_000) + ']'.repeat(1_000_000),
    ],
  ])('%s → invalid_syntax', async (_name, input) => {
    await expect(jsonToCsv(input)).rejects.toMatchObject(
      failsWith('invalid_syntax'),
    );
  });
});
