import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';

import type { TransformParams } from '../transformer';
import { ConversionRunner } from './conversion-runner';

/** The real runner and real processes; only the converters are fake (fake-child.ts). */
class TestRunner extends ConversionRunner {
  protected override readonly childPath = join(__dirname, 'fake-child.ts');
}

describe('ConversionRunner', () => {
  // Every child compiles TypeScript on start, which takes about a second.
  jest.setTimeout(30_000);

  let directory: string;
  let settings: Record<string, number>;
  let runner: ConversionRunner;
  let logs: string[];
  let jobs: number;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'conversion-runner-spec-'));
    await writeFile(join(directory, 'input'), 'hello');
    settings = {
      TRANSFORM_TIMEOUT_MS: 20_000,
      TRANSFORM_MAX_OUTPUT_BYTES: 10_000,
      TRANSFORM_MAX_CONCURRENCY: 2,
      TRANSFORM_QUEUE_LIMIT: 1,
    };
    runner = new TestRunner({
      get: (key: string) => settings[key],
    } as unknown as ConfigService);
    logs = [];
    jobs = 0;
    jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((line: string) => void logs.push(line));
  });
  afterEach(async () => {
    runner.onModuleDestroy();
    jest.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  const run = (
    source: string,
    params: TransformParams = {},
    signal?: AbortSignal,
  ) =>
    runner.run(
      {
        source,
        target: 'any',
        params,
        inputPath: join(directory, 'input'),
        outputPath: join(directory, `output-${jobs++}`),
      },
      signal,
    );
  const output = () => readFile(join(directory, 'output-0'), 'utf8');

  /** Starts the endless loop and waits until it is really running. */
  const startLoop = async (name: string, signal?: AbortSignal) => {
    const pidFile = join(directory, name);
    const result = run('loop', { pidFile }, signal);
    for (;;) {
      const pid = Number(await readFile(pidFile, 'utf8').catch(() => ''));
      if (pid) return { result, pid };
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0); // signal 0 only asks whether the process exists
      return true;
    } catch {
      return false;
    }
  };

  it('success → the size and the facts, the result is in the output file', async () => {
    expect(await run('copy')).toEqual({
      ok: true,
      size: 5,
      facts: { width: 7 },
    });
    expect(await output()).toBe('hello');
  });

  it("the child sees none of the app's environment", async () => {
    process.env.RUNNER_SPEC_SECRET = 'jwt-secret';
    try {
      expect(await run('env')).toMatchObject({ ok: true });
    } finally {
      delete process.env.RUNNER_SPEC_SECRET;
    }
    const seen = await output();
    expect(seen).not.toContain('jwt-secret');
    expect(Object.keys(JSON.parse(seen) as object)).not.toContain('PATH');
  });

  it.each([
    ['refuse', 'invalid_syntax'],
    ['bug', 'engine_failed'],
    ['unknown', 'engine_failed'],
    ['crash', 'engine_failed'],
    ['memory', 'engine_failed'],
  ])('converter "%s" → %s', async (source, code) => {
    expect(await run(source)).toEqual({ ok: false, code });
    expect(logs.join()).not.toContain('secret');
  });

  it('a result over the limit → output_too_large', async () => {
    settings.TRANSFORM_MAX_OUTPUT_BYTES = 4;
    expect(await run('copy')).toEqual({ ok: false, code: 'output_too_large' });
  });

  it('a crashed conversion frees its slot', async () => {
    settings.TRANSFORM_MAX_CONCURRENCY = 1;
    settings.TRANSFORM_QUEUE_LIMIT = 0;
    expect(await run('crash')).toMatchObject({ code: 'engine_failed' });
    expect(await run('copy')).toMatchObject({ ok: true });
  });

  it('an endless loop is killed at the deadline → timeout, and the process is gone', async () => {
    settings.TRANSFORM_TIMEOUT_MS = 2_500;
    const { result, pid } = await startLoop('pid');
    expect(isAlive(pid)).toBe(true);

    expect(await result).toEqual({ ok: false, code: 'timeout' });
    expect(isAlive(pid)).toBe(false);
  });

  it('the client disconnects → the process is killed at once', async () => {
    const client = new AbortController();
    const { result, pid } = await startLoop('pid', client.signal);

    client.abort();

    expect(await result).toEqual({ ok: false, code: 'client_aborted' });
    expect(isAlive(pid)).toBe(false);
  });

  it('a client that is already gone starts nothing', async () => {
    expect(await run('copy', {}, AbortSignal.abort())).toEqual({
      ok: false,
      code: 'client_aborted',
    });
    await expect(access(join(directory, 'output-0'))).rejects.toThrow();
  });

  it('all slots taken: one waits and runs later, the next → engine_busy', async () => {
    settings.TRANSFORM_MAX_CONCURRENCY = 1;
    const client = new AbortController();
    const first = await startLoop('pid', client.signal);

    const second = run('copy');
    expect(await run('copy')).toEqual({ ok: false, code: 'engine_busy' });

    client.abort();
    await first.result;
    expect(await second).toMatchObject({ ok: true, size: 5 });
  });

  it('waiting counts against the deadline and can be abandoned; the line is free afterwards', async () => {
    settings.TRANSFORM_MAX_CONCURRENCY = 1;
    const blocker = new AbortController();
    const first = await startLoop('pid', blocker.signal);

    settings.TRANSFORM_TIMEOUT_MS = 100;
    expect(await run('copy')).toEqual({ ok: false, code: 'timeout' });

    settings.TRANSFORM_TIMEOUT_MS = 20_000;
    const client = new AbortController();
    const left = run('copy', {}, client.signal);
    client.abort();
    expect(await left).toEqual({ ok: false, code: 'client_aborted' });

    const next = run('copy');
    blocker.abort();
    await first.result;
    expect(await next).toMatchObject({ ok: true });
  });

  it('app shutdown kills the running conversion and starts no other', async () => {
    settings.TRANSFORM_MAX_CONCURRENCY = 1;
    const { result, pid } = await startLoop('pid');
    const waiting = run('copy');

    runner.onModuleDestroy();

    const stopped = { ok: false, code: 'engine_failed' };
    expect(await result).toEqual(stopped);
    expect(isAlive(pid)).toBe(false);
    expect(await waiting).toEqual(stopped);
    expect(await run('copy')).toEqual(stopped);
    // Neither of the two ever started a child.
    await expect(access(join(directory, 'output-1'))).rejects.toThrow();
    await expect(access(join(directory, 'output-2'))).rejects.toThrow();
  });
});
