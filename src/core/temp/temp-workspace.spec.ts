import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';

import { Logger } from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';

import { STALE_AFTER_MS, TempWorkspaces } from './temp-workspace';

/** Against the real file system: permissions, links and cleanup are what is being tested. */
describe('TempWorkspaces', () => {
  let base: string;
  let root: string;
  let logs: string[];

  const make = (path = root) =>
    new TempWorkspaces({ get: () => path } as unknown as ConfigService);
  const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'temp-workspace-spec-'));
    root = join(base, 'root');
    logs = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((line: string) => void logs.push(line));
    }
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(base, { recursive: true, force: true });
  });

  describe('create / dispose', () => {
    it('each workspace is its own directory, closed to other users', async () => {
      const [a, b] = await Promise.all([make().create(), make().create()]);

      expect(dirname(a.inputPath)).not.toBe(dirname(b.inputPath));
      expect(await modeOf(root)).toBe(0o700);
      expect(await modeOf(dirname(a.inputPath))).toBe(0o700);
    });

    it('dispose removes the files; a second call does nothing', async () => {
      const workspace = await make().create();
      await writeFile(workspace.inputPath, 'in');
      await writeFile(workspace.outputPath, 'out');

      await workspace.dispose();
      await workspace.dispose();

      expect(await readdir(root)).toEqual([]);
      expect(logs).toEqual([]);
    });

    it('an opened output can still be read after dispose', async () => {
      const workspace = await make().create();
      await writeFile(workspace.outputPath, 'result');

      const stream = await workspace.openOutput();
      await workspace.dispose();

      expect(await text(stream)).toBe('result');
    });

    it('no output file → 503', async () => {
      const workspace = await make().create();
      await expect(workspace.openOutput()).rejects.toMatchObject({
        status: 503,
      });
    });

    it('an existing root open to others is closed again', async () => {
      await mkdir(root);
      await chmod(root, 0o777);

      await make().create();

      expect(await modeOf(root)).toBe(0o700);
    });
  });

  describe('an unusable root → 503, and the path is never logged', () => {
    it.each([
      [
        'a link to another directory',
        async () => {
          await mkdir(join(base, 'elsewhere'));
          await symlink(join(base, 'elsewhere'), root);
        },
      ],
      ['a file', () => writeFile(root, 'x')],
    ])('%s', async (_name, arrange) => {
      await arrange();

      await expect(make().create()).rejects.toMatchObject({
        status: 503,
        code: 'service_unavailable',
      });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/^temp\.unavailable op=create code=\w+$/);
    });
  });

  it('shutdown removes the workspaces still in use, and only those', async () => {
    const temp = make();
    const open = await temp.create();
    await writeFile(open.inputPath, 'half an upload');
    await (await temp.create()).dispose();
    const other = await make().create(); // another instance on the same machine

    const closing = await temp.create();
    void closing.dispose(); // already being deleted: the shutdown waits for it

    await temp.beforeApplicationShutdown();
    await expect(access(dirname(closing.inputPath))).rejects.toThrow();
    await open.dispose(); // its request may still get this far

    await expect(access(dirname(open.inputPath))).rejects.toThrow();
    await expect(access(dirname(other.inputPath))).resolves.toBeUndefined();
    expect(logs).toEqual([]);
  });

  describe('sweep at startup', () => {
    it('removes only old workspaces, never fresh ones or files it did not create', async () => {
      const temp = make();
      const old = await temp.create();
      const fresh = await temp.create();
      const past = new Date(Date.now() - STALE_AFTER_MS - 1000);
      await utimes(dirname(old.inputPath), past, past);
      await mkdir(join(root, 'someone-else'));
      await utimes(join(root, 'someone-else'), past, past);

      await temp.onApplicationBootstrap();

      await expect(access(dirname(old.inputPath))).rejects.toThrow();
      await expect(access(dirname(fresh.inputPath))).resolves.toBeUndefined();
      await expect(access(join(root, 'someone-else'))).resolves.toBeUndefined();
      expect(logs).toEqual(['temp.swept count=1']);
    });

    it('an unusable root does not stop the boot', async () => {
      await writeFile(root, 'x');

      await expect(make().sweep()).resolves.toBe(0);
      expect(logs[0]).toMatch(/^temp\.sweep_failed code=\w+$/);
    });
  });
});
