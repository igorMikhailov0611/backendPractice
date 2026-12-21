import { Logger } from '@nestjs/common';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';

import { LocalStorageAdapter, resolveKey } from './local-storage.adapter';
import { describeStorageAdapterContract } from './storage-adapter.contract';

const collect = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

/** chmod 000 means nothing to root (CI containers often run as root): skip those cases there. */
const runsAsRoot = process.getuid?.() === 0;

describe('resolveKey (path traversal guard)', () => {
  const ROOT = '/srv/storage';

  it.each([
    ['a flat key', 'photo.webp', '/srv/storage/photo.webp'],
    [
      'a nested key',
      'users/0f9c/3b1e.webp',
      '/srv/storage/users/0f9c/3b1e.webp',
    ],
    [
      '".." inside a name (not a segment)',
      'a..b.webp',
      '/srv/storage/a..b.webp',
    ],
  ])('accepts %s', (_name, key, expected) => {
    expect(resolveKey(ROOT, key)).toBe(expected);
  });

  it.each([
    ['an empty key', ''],
    ['an absolute key', '/etc/passwd'],
    ['a parent segment', '../outside.webp'],
    ['a parent segment in the middle', 'users/../../etc/passwd'],
    ['a parent segment that stays inside the root', 'users/../photo.webp'],
    ['only a parent segment', '..'],
    ['a trailing parent segment', 'users/..'],
    ['a NUL byte', 'photo.webp\0.png'],
    ['a backslash (a separator on Windows)', 'users\\..\\..\\secret'],
  ])('rejects %s', (_name, key) => {
    expect(resolveKey(ROOT, key)).toBeNull();
  });

  it('never returns a path outside the root', () => {
    for (const key of ['a', 'a/b', 'a/./b', './a']) {
      const path = resolveKey(ROOT, key);
      if (path !== null) expect(path.startsWith(`${ROOT}/`)).toBe(true);
    }
  });
});

describe('LocalStorageAdapter', () => {
  let root: string;
  let adapter: LocalStorageAdapter;
  let logs: string[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'storage-spec-'));
    adapter = new LocalStorageAdapter(root);
    logs = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((m: string) => void logs.push(m));
    }
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    // Give permissions back first, or rm cannot delete what a test locked.
    await chmod(join(root, 'users'), 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  const put = async (key: string, bytes: string) => {
    await mkdir(join(root, key, '..'), { recursive: true });
    await writeFile(join(root, key), bytes);
  };

  /** Nothing a caller could use to locate the object may reach a log line. */
  const expectNoLeak = (key: string) => {
    for (const line of logs) {
      expect(line).not.toContain(root);
      expect(line).not.toContain(key);
    }
  };

  describe('read', () => {
    it('found → streams the exact bytes and reports the size', async () => {
      await put('users/u1/p.webp', 'RIFF-webp-bytes');

      const result = await adapter.read('users/u1/p.webp');

      expect(result.status).toBe('found');
      if (result.status !== 'found') return;
      expect(result.size).toBe(15);
      expect((await collect(result.stream)).toString()).toBe('RIFF-webp-bytes');
    });

    it('no file → not_found, nothing logged (an expected outcome)', async () => {
      await expect(adapter.read('users/u1/missing.webp')).resolves.toEqual({
        status: 'not_found',
      });
      expect(logs).toEqual([]);
    });

    it('a parent in the path is a file (ENOTDIR) → not_found', async () => {
      await put('users', 'a file, not a directory');

      await expect(adapter.read('users/u1/p.webp')).resolves.toEqual({
        status: 'not_found',
      });
    });

    it('a directory at the key → not_found (no object there)', async () => {
      await mkdir(join(root, 'users/u1'), { recursive: true });

      await expect(adapter.read('users/u1')).resolves.toEqual({
        status: 'not_found',
      });
    });

    (runsAsRoot ? it.skip : it)(
      'permission denied (EACCES) → unavailable + an audit line with the code only',
      async () => {
        await put('users/u1/p.webp', 'x');
        await chmod(join(root, 'users'), 0o000);

        await expect(adapter.read('users/u1/p.webp')).resolves.toEqual({
          status: 'unavailable',
        });
        expect(logs).toEqual([
          'storage.error driver=local op=read code=EACCES',
        ]);
        expectNoLeak('users/u1/p.webp');
      },
    );

    it('a traversal key → not_found WITHOUT touching the file system outside the root', async () => {
      // A real file next to the root: the key below would reach it if it were not refused.
      const outside = `${root}-outside.webp`;
      await writeFile(outside, 'secret');
      const key = `../${outside.split('/').pop()}`;

      try {
        await expect(adapter.read(key)).resolves.toEqual({
          status: 'not_found',
        });
        expect(logs).toEqual(['storage.invalid_key driver=local op=read']);
        expectNoLeak(key);
      } finally {
        await rm(outside, { force: true });
      }
    });
  });

  describe('delete', () => {
    it('existing → deleted, and the file is gone', async () => {
      await put('users/u1/p.webp', 'x');

      await expect(adapter.delete('users/u1/p.webp')).resolves.toEqual({
        status: 'deleted',
      });
      await expect(readFile(join(root, 'users/u1/p.webp'))).rejects.toThrow();
    });

    it('missing → not_found (deleting twice is safe for a cleanup retry)', async () => {
      await put('users/u1/p.webp', 'x');
      await adapter.delete('users/u1/p.webp');

      await expect(adapter.delete('users/u1/p.webp')).resolves.toEqual({
        status: 'not_found',
      });
    });

    (runsAsRoot ? it.skip : it)(
      'permission denied → unavailable, the file stays',
      async () => {
        await put('users/u1/p.webp', 'x');
        await chmod(join(root, 'users/u1'), 0o555);

        try {
          await expect(adapter.delete('users/u1/p.webp')).resolves.toEqual({
            status: 'unavailable',
          });
          expect(logs).toEqual([
            'storage.error driver=local op=delete code=EACCES',
          ]);
        } finally {
          await chmod(join(root, 'users/u1'), 0o755);
        }
        await expect(
          readFile(join(root, 'users/u1/p.webp'), 'utf8'),
        ).resolves.toBe('x');
      },
    );

    it('an absolute key → not_found, the target is untouched', async () => {
      const outside = `${root}-victim.txt`;
      await writeFile(outside, 'keep me');

      try {
        await expect(adapter.delete(outside)).resolves.toEqual({
          status: 'not_found',
        });
        await expect(readFile(outside, 'utf8')).resolves.toBe('keep me');
        expect(logs).toEqual(['storage.invalid_key driver=local op=delete']);
      } finally {
        await rm(outside, { force: true });
      }
    });
  });
});

/** The driver-agnostic contract (storage-adapter.contract.ts), here on a throwaway directory. */
describeStorageAdapterContract('local', async () => {
  const root = await mkdtemp(join(tmpdir(), 'storage-contract-'));
  return {
    adapter: new LocalStorageAdapter(root),
    put: async (key, bytes) => {
      await mkdir(join(root, key, '..'), { recursive: true });
      await writeFile(join(root, key), bytes);
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
});
