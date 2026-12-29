import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { type Transformer, TransformFailure } from '../transformer';
import { executeJob } from './child-runtime';
import { parseResult } from './conversion-job';

describe('executeJob (what the child does, run in this process)', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'child-runtime-spec-'));
    await writeFile(join(directory, 'input'), 'hello');
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  const execute = (
    transform: Transformer['transform'] | undefined,
    maxOutputBytes = 100,
  ) =>
    executeJob(
      {
        source: 'a',
        target: 'b',
        params: { quality: 1 },
        inputPath: join(directory, 'input'),
        outputPath: join(directory, 'output'),
        maxOutputBytes,
      },
      () => transform && { transform },
    );

  it('passes the params and streams the result; the limit itself is allowed', async () => {
    const seen: unknown[] = [];
    const result = await execute(async (input, params, output) => {
      seen.push(params);
      await pipeline(input, output);
    }, 5);

    expect(result).toEqual({ ok: true, size: 5, facts: {} });
    expect(seen).toEqual([{ quality: 1 }]);
    expect(await readFile(join(directory, 'output'), 'utf8')).toBe('hello');
  });

  it('a converter that does not end its output does not hang', async () => {
    const result = await execute((_input, _params, output) => {
      output.write('x');
      return Promise.resolve();
    });
    expect(result).toMatchObject({ ok: true, size: 1 });
  });

  it('over the limit → output_too_large', async () => {
    expect(
      await execute((input, _params, output) => pipeline(input, output), 4),
    ).toEqual({ ok: false, code: 'output_too_large' });
  });

  it.each([
    [
      'a TransformFailure keeps its code',
      () => Promise.reject(new TransformFailure('unsafe_content')),
      'unsafe_content',
    ],
    [
      'any other error',
      () => Promise.reject(new Error('content')),
      'engine_failed',
    ],
    ['no converter for the pair', undefined, 'engine_failed'],
  ])('%s', async (_name, transform, code) => {
    expect(await execute(transform)).toEqual({ ok: false, code });
  });

  it('never overwrites an existing output file', async () => {
    await writeFile(join(directory, 'output'), 'already here');
    expect(
      await execute((input, _params, output) => pipeline(input, output)),
    ).toEqual({ ok: false, code: 'engine_failed' });
    expect(await readFile(join(directory, 'output'), 'utf8')).toBe(
      'already here',
    );
  });
});

describe('parseResult (the child is not trusted)', () => {
  it('keeps only numeric facts', () => {
    expect(
      parseResult({ ok: true, size: 3, facts: { width: 1, text: 'content' } }),
    ).toEqual({ ok: true, size: 3, facts: { width: 1 } });
  });

  it('accepts a known code', () => {
    expect(parseResult({ ok: false, code: 'invalid_image' })).toEqual({
      ok: false,
      code: 'invalid_image',
    });
  });

  it.each([
    [null],
    ['text'],
    [{}],
    [{ ok: true }],
    [{ ok: true, size: '5' }],
    [{ ok: false, code: 'Unexpected token < in file' }],
  ])('%j → engine_failed', (message) => {
    expect(parseResult(message)).toEqual({ ok: false, code: 'engine_failed' });
  });
});
