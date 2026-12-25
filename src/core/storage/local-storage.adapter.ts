import { Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import {
  type FileHandle,
  mkdir,
  open,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  isFolderPrefix,
  isWellFormedKey,
  StorageAdapter,
  type StorageDeleteResult,
  type StorageListResult,
  type StorageNotFound,
  type StorageReadResult,
  type StorageUnavailable,
  type StorageWriteResult,
} from './storage.adapter';

type Op = 'read' | 'delete' | 'write' | 'list';

const NOT_FOUND: StorageNotFound = { status: 'not_found' };
const UNAVAILABLE: StorageUnavailable = { status: 'unavailable' };

/**
 * Turns an opaque storage key into an absolute path INSIDE `root`, or `null` when the key must not be
 * used. `root` is already absolute (StorageModule resolves it).
 *
 * The key comes from our own DB, not from the client, but it is still checked: a bad row (a bug, a
 * manual UPDATE, a future upload path that forgets to sanitize) must never let a read or a delete
 * escape the storage root (path traversal: `../../etc/passwd`, `/etc/passwd`).
 *
 * Two independent layers, so one mistake in either is not enough to escape:
 * 1. The key's shape: `isWellFormedKey`, shared with every driver. `isAbsolute` on top of it, for
 *    the platform's own idea of absolute (e.g. `C:\…` on Windows).
 * 2. The resolved path must start with `root + sep`. Plain `root` would let `/srv/storage-evil` pass
 *    a check for `/srv/storage`.
 * Symlinks inside the root are not followed up here: nothing in the app creates them.
 */
export function resolveKey(root: string, key: string): string | null {
  if (!isWellFormedKey(key) || isAbsolute(key)) {
    return null;
  }

  const path = resolve(root, key);
  return path.startsWith(root + sep) ? path : null;
}

/**
 * `StorageAdapter` on the local file system (spec §1: `local-storage` for development and test, a
 * single instance only). Keys map to files under `root`: `users/<id>/<name>.webp` →
 * `<root>/users/<id>/<name>.webp`.
 */
export class LocalStorageAdapter extends StorageAdapter {
  private readonly logger = new Logger(LocalStorageAdapter.name);

  constructor(private readonly root: string) {
    super();
  }

  async read(key: string): Promise<StorageReadResult> {
    const path = this.pathFor(key, 'read');
    if (path === null) return NOT_FOUND;

    // open() first, then stream from the handle: createReadStream(path) opens lazily, so a missing
    // file would only surface as an 'error' event AFTER we had already answered "found".
    let handle: FileHandle;
    try {
      handle = await open(path, 'r');
    } catch (error) {
      return this.failure('read', error);
    }

    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        // A directory (or anything else) at the key's place: there is no object here.
        await handle.close();
        return NOT_FOUND;
      }
      // autoClose (the default) closes the handle when the stream ends or is destroyed.
      return {
        status: 'found',
        stream: handle.createReadStream(),
        size: stat.size,
      };
    } catch (error) {
      await handle.close().catch(() => undefined);
      return this.failure('read', error);
    }
  }

  async delete(key: string): Promise<StorageDeleteResult> {
    const path = this.pathFor(key, 'delete');
    if (path === null) return NOT_FOUND;

    try {
      await unlink(path);
      return { status: 'deleted' };
    } catch (error) {
      return this.failure('delete', error);
    }
  }

  /**
   * Temp file + `rename`: rename inside one file system is atomic, so a concurrent `read` sees either
   * no object or the whole object, never a half-written photo. `wx` = fail if the temp name exists.
   * The content type is not stored: the file system has no place for it, and photos are always WebP.
   */
  // No `contentType` parameter: an override may take fewer arguments, and this driver ignores it.
  async write(key: string, bytes: Buffer): Promise<StorageWriteResult> {
    const path = this.pathFor(key, 'write');
    if (path === null) return UNAVAILABLE;

    const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temp, bytes, { flag: 'wx' });
      await rename(temp, path);
      return { status: 'written' };
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      this.logFailure('write', error);
      return UNAVAILABLE;
    }
  }

  /** Every file under `<root>/<prefix>` (recursively) whose mtime is before `cutoff`, as `/`-keys. */
  async listOlderThan(
    prefix: string,
    cutoff: Date,
  ): Promise<StorageListResult> {
    const dir = isFolderPrefix(prefix) ? resolveKey(this.root, prefix) : null;
    if (dir === null) {
      this.logger.warn(`storage.invalid_key driver=local op=list`);
      return UNAVAILABLE;
    }

    try {
      const entries = await readdir(dir, {
        recursive: true,
        withFileTypes: true,
      });
      const keys: string[] = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const path = join(entry.parentPath, entry.name);
        const { mtime } = await stat(path);
        if (mtime < cutoff) {
          // Keys always use `/`, whatever the platform separator is.
          keys.push(relative(this.root, path).split(sep).join('/'));
        }
      }
      return { status: 'listed', keys };
    } catch (error) {
      // No folder yet = nothing was ever written under the prefix.
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return { status: 'listed', keys: [] };
      }
      this.logFailure('list', error);
      return UNAVAILABLE;
    }
  }

  /** `resolveKey` + an audit line for a refused key. The key itself is never logged. */
  private pathFor(key: string, op: Op): string | null {
    const path = resolveKey(this.root, key);
    if (path === null) {
      this.logger.warn(`storage.invalid_key driver=local op=${op}`);
    }
    return path;
  }

  /**
   * Maps an fs error to a result. Only `error.code` is logged: Node's `error.message` (and `.path`)
   * contain the absolute path, which would leak the key and the server's directory layout.
   */
  private failure(
    op: 'read' | 'delete',
    error: unknown,
  ): StorageNotFound | StorageUnavailable {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // ENOENT: no such file. ENOTDIR: a parent in the path is a file, so the object cannot exist.
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return NOT_FOUND;
    }
    this.logFailure(op, error);
    return UNAVAILABLE;
  }

  /** The fs error CODE only: `message` and `path` contain the absolute path. */
  private logFailure(op: Op, error: unknown): void {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    this.logger.warn(
      `storage.error driver=local op=${op} code=${code ?? 'unknown'}`,
    );
  }
}
