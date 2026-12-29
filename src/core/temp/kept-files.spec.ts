import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';

import { KeptFiles } from './kept-files';

const NAME = `${'a'.repeat(64)}.json`;

describe('KeptFiles', () => {
  let root: string;
  let kept: KeptFiles;
  let logs: string[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kept-spec-'));
    kept = new KeptFiles({ get: () => root } as unknown as ConfigService);
    logs = [];
    for (const level of ['warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((m: string) => void logs.push(m));
    }
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  const output = async (content = 'result') => {
    const path = join(root, 'output');
    await writeFile(path, content);
    return path;
  };

  it('nothing was ever kept → an empty list, nothing logged', async () => {
    expect(await kept.list()).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('moves the file into a private folder, and gives it back until it is removed', async () => {
    const path = await output();
    await kept.keep(path, NAME);

    await expect(stat(path)).rejects.toThrow();
    expect((await stat(join(root, 'kept'))).mode & 0o077).toBe(0);
    expect((await kept.list()).map(({ name }) => name)).toEqual([NAME]);
    expect(await kept.read(NAME)).toEqual({
      status: 'found',
      bytes: Buffer.from('result'),
    });

    await kept.remove(NAME);
    await kept.remove(NAME); // already gone is fine
    expect(await kept.list()).toEqual([]);
    expect(await kept.read(NAME)).toEqual({ status: 'missing' });
    expect(logs).toEqual([]);
  });

  it('the age counts from when the content was written', async () => {
    const path = await output();
    await utimes(path, 1000, 1000);
    await kept.keep(path, NAME);

    expect(await kept.list(1_060_000)).toEqual([{ name: NAME, ageMs: 60_000 }]);
  });

  it('ignores files it did not name', async () => {
    await mkdir(join(root, 'kept'));
    await writeFile(join(root, 'kept', '.DS_Store'), '');

    expect(await kept.list()).toEqual([]);
  });

  it('a name that is a path is refused', async () => {
    expect(await kept.read('../../etc/passwd')).toEqual({ status: 'missing' });
    await expect(kept.keep(await output(), '../x')).rejects.toMatchObject({
      code: 'service_unavailable',
    });
  });

  it('a file that is there but cannot be read is not "missing"; no path in the log', async () => {
    await mkdir(join(root, 'kept', NAME), { recursive: true }); // a folder: EISDIR

    expect(await kept.read(NAME)).toEqual({ status: 'unavailable' });
    expect(logs).toEqual(['temp.kept_failed op=read code=EISDIR']);
  });

  it('a file that cannot be moved → 503, and no path in the log', async () => {
    await expect(kept.keep(join(root, 'missing'), NAME)).rejects.toMatchObject({
      code: 'service_unavailable',
    });
    expect(logs).toEqual(['temp.unavailable op=keep code=ENOENT']);
  });
});
