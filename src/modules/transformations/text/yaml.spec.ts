import { PassThrough, Readable } from 'node:stream';
import { text } from 'node:stream/consumers';

import type { TextDocument } from './text-document';
import { yamlReader } from './yaml.reader';
import { yamlWriter } from './yaml.writer';

const read = async (yaml: string): Promise<unknown> => {
  const document = await yamlReader.read(Readable.from([Buffer.from(yaml)]));
  return document.kind === 'tree' ? document.value : undefined;
};
const write = async (document: TextDocument): Promise<string> => {
  const output = new PassThrough();
  const [result] = await Promise.all([
    text(output),
    yamlWriter.write(document, output),
  ]);
  return result;
};
const writeTree = (value: unknown) => write({ kind: 'tree', value });

describe('yamlReader', () => {
  it('JSON types, by the YAML 1.2 rules', async () => {
    expect(
      await read(
        'i: 1\nf: 1.5\nb: true\nn: ~\nempty:\ns: text\nyes: no\ndate: 2020-01-01\nq: "001"\nl: [1, {a: b}]\n',
      ),
    ).toEqual({
      i: 1,
      f: 1.5,
      b: true,
      n: null,
      empty: null,
      s: 'text',
      yes: 'no',
      date: '2020-01-01',
      q: '001',
      l: [1, { a: 'b' }],
    });
  });

  it('an integer beyond the safe range keeps its digits', async () => {
    expect(await read('12345678901234567890')).toBe(12345678901234567890n);
  });

  it('plain tags, simple non-text keys, `__proto__`, an explicit null document', async () => {
    expect(await read('a: !!str 001\nb: ! 12')).toEqual({ a: '001', b: '12' });
    expect(await read('1: a\ntrue: b')).toEqual({ 1: 'a', true: 'b' });
    expect(Object.keys((await read('__proto__: 1')) as object)).toEqual([
      '__proto__',
    ]);
    expect(await read('---\n')).toBeNull();
  });

  it('aliases repeat their anchor; the last one with that name counts', async () => {
    expect(await read('a: &x [1]\nb: *x\nc: &x 2\nd: *x')).toEqual({
      a: [1],
      b: [1],
      c: 2,
      d: 2,
    });
  });

  it('more aliases of one anchor than the library allows by default', async () => {
    const value = await read(`a: &x {b: 1}\nl: [${'*x,'.repeat(500)}]`);
    expect((value as { l: unknown[] }).l).toHaveLength(500);
  });

  it.each([
    ['broken syntax', 'a: [1', 'invalid_syntax'],
    ['a tab as indentation', 'a:\n\t- b', 'invalid_syntax'],
    ['two documents', 'a: 1\n---\nb: 2', 'invalid_syntax'],
    ['only a comment', '# nothing', 'invalid_syntax'],
    ['YAML 1.1', '%YAML 1.1\n---\na: yes', 'invalid_syntax'],
    ['a repeated key', 'a: 1\na: 2', 'invalid_syntax'],
    ['a key repeated as a number', '1: a\n"1": b', 'invalid_syntax'],
    ['an unknown alias', 'a: *x', 'invalid_syntax'],
    ['a tag that does not fit', 'a: !!int abc', 'invalid_syntax'],
    ['a JavaScript tag', 'a: !!js/function "x"', 'unsafe_content'],
    ['a custom tag', 'a: !foo {b: 1}', 'unsafe_content'],
    ['a custom tag on a key', '!foo a: 1', 'unsafe_content'],
    ['a type JSON lacks', 'a: !!binary aGk=', 'unsafe_content'],
    ['a set', '!!set {a, b}', 'unsafe_content'],
    ['infinity', 'a: .inf', 'structure_mismatch'],
    ['not a number', 'a: .nan', 'structure_mismatch'],
    ['a list as a key', '? [a]\n: 1', 'structure_mismatch'],
    ['an empty key', '~: 1', 'structure_mismatch'],
    ['an alias inside its own anchor', '&a [*a]', 'structure_mismatch'],
    ['deep nesting', '['.repeat(200) + ']'.repeat(200), 'structure_mismatch'],
    [
      'nesting beyond the parser',
      '['.repeat(20_000) + ']'.repeat(20_000),
      'invalid_syntax',
    ],
    [
      'nesting hidden behind aliases',
      Array.from({ length: 200 }, (_, i) =>
        i === 0 ? '- &a0 [x]' : `- &a${i} [*a${i - 1}]`,
      ).join('\n'),
      'structure_mismatch',
    ],
    [
      'a billion laughs',
      Array.from({ length: 10 }, (_, i) =>
        i === 0
          ? 'a0: &a0 [lol]'
          : `a${i}: &a${i} [${Array(10)
              .fill(`*a${i - 1}`)
              .join(',')}]`,
      ).join('\n'),
      'output_too_large',
    ],
  ])('%s → refused', async (_name, yaml, code) => {
    await expect(read(yaml)).rejects.toMatchObject({ code });
  });

  it('many keys in one map do not take quadratic time', async () => {
    const lines = Array.from({ length: 60_000 }, (_, i) => `k${i}: ${i}`);
    expect(Object.keys((await read(lines.join('\n'))) as object)).toHaveLength(
      60_000,
    );
  }, 10_000);
});

describe('yamlWriter', () => {
  it('a table: column order kept, text that looks like another type quoted', async () => {
    async function* rows() {
      yield ['001', 'yes', ''];
      yield* await Promise.resolve([['x', 'null', '2020-01-01']]);
    }
    expect(
      await write({ kind: 'table', columns: ['b', '1', 'a'], rows: rows() }),
    ).toBe(
      '- b: "001"\n  "1": "yes"\n  a: ""\n- b: x\n  "1": "null"\n  a: "2020-01-01"\n',
    );
  });

  it('a table without rows → an empty list', async () => {
    const rows = Readable.from([]) as AsyncIterable<string[]>;
    expect(await write({ kind: 'table', columns: ['a'], rows })).toBe('[]\n');
  });

  it('what it writes reads back unchanged', async () => {
    const shared = { same: 1 };
    const value = {
      big: 12345678901234567890n,
      numbers: [0, -1, 1.5, 1e21],
      other: [null, true, [], {}, [[1]]],
      strings: [
        ' \n\nx', // wrong in a `|` block
        'a\r\nb',
        '\t',
        '\0\u0085\u2028\uFEFF',
        '# no',
        '- a: b',
        '---',
        '*a &b !c',
        '😀',
        'x'.repeat(500),
      ],
      twice: [shared, shared],
      '<<': '',
      '': '~',
      ['k'.repeat(2000)]: 1,
    };
    const yaml = await writeTree(value);
    expect(yaml).not.toMatch(/&a|\*a1/);
    expect(await read(yaml)).toEqual(value);
  });

  it('half of an emoji is escaped, never written as �', async () => {
    expect(await writeTree(['\ud83d'])).toBe('- "\\ud83d"\n');
  });
});
