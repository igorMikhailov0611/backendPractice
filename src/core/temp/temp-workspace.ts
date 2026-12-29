import { createWriteStream } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
  stat,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  type BeforeApplicationShutdown,
  HttpStatus,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';

/** Every workspace directory starts with this; the sweep never touches anything else. */
const PREFIX = 'job-';

/**
 * A workspace lives for one request: an upload plus at most 30 s of conversion. One hour is far beyond
 * that, so the sweep can't take files from a request still running, even in another instance on the
 * same machine that shares the directory.
 */
export const STALE_AFTER_MS = 60 * 60 * 1000;

/** fs messages contain the full path, so only the short code (`ENOSPC`, `EACCES`…) is ever logged. */
const codeOf = (error: unknown): string =>
  (error as NodeJS.ErrnoException)?.code ?? 'unknown';

export const tempUnavailable = (): ApiException =>
  new ApiException(
    HttpStatus.SERVICE_UNAVAILABLE,
    'service_unavailable',
    'Temporary storage is unavailable',
  );

/** Two fixed names inside a random directory. The client's file name is never part of a path. */
export interface TempWorkspace {
  readonly inputPath: string;
  readonly outputPath: string;
  /**
   * Writes `source` to the output file, to the end. `source` is closed whatever happens.
   * @returns the number of bytes.
   * @throws the error of either side, or an AbortError.
   */
  fillOutput(source: Readable, signal: AbortSignal): Promise<number>;
  /**
   * Opens the finished output for reading. The stream survives `dispose()`: an open file keeps its data
   * after its name is deleted (POSIX). It closes itself at the end or when destroyed.
   * @throws ApiException 503 when it cannot be opened.
   */
  openOutput(): Promise<Readable>;
  /** Deletes the directory. Never throws, and a second call does nothing: made for `finally`. */
  dispose(): Promise<void>;
}

/**
 * Private scratch space for one conversion (common doc 1.3.4). Together with the storage adapters this
 * is the only code that uses `fs`; permanent files go through StorageAdapter, never here.
 *
 * Usage: `const ws = await workspaces.create(); try { … } finally { await ws.dispose(); }`
 */
@Injectable()
export class TempWorkspaces
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(TempWorkspaces.name);
  private readonly root: string;
  /** `dispose` of every workspace that still exists, also while it is being deleted. */
  private readonly inUse = new Set<() => Promise<void>>();

  constructor(config: ConfigService) {
    // Fixed once at startup, so a later process.chdir() cannot move it.
    this.root = resolve(config.get('TRANSFORM_TEMP_DIR'));
  }

  /** Leftovers of a process that was killed before its `finally` blocks ran. */
  async onApplicationBootstrap(): Promise<void> {
    await this.sweep();
  }

  /**
   * A normal shutdown (SIGTERM) does not wait for every request, e.g. a stalled upload, so their
   * `finally` blocks may never run. The sweep covers only what no code can: a crash or SIGKILL.
   */
  async beforeApplicationShutdown(): Promise<void> {
    await Promise.all([...this.inUse].map((dispose) => dispose()));
  }

  /** @throws ApiException 503 when the directory cannot be created (doc 1.4: temporary area unavailable). */
  async create(): Promise<TempWorkspace> {
    let directory: string;
    try {
      await this.ensureRoot();
      // mkdtemp adds six random characters and creates the directory with mode 0700, atomically.
      directory = await mkdtemp(join(this.root, PREFIX));
    } catch (error) {
      this.logger.error(`temp.unavailable op=create code=${codeOf(error)}`);
      throw tempUnavailable();
    }

    // One deletion, however often it is asked for: the request and a shutdown may both want it, and the
    // shutdown must then wait for the one already running.
    let removal: Promise<void> | undefined;
    const dispose = () =>
      (removal ??= this.remove(directory).then(
        () => void this.inUse.delete(dispose),
      ));
    this.inUse.add(dispose);
    const outputPath = join(directory, 'output');
    return {
      inputPath: join(directory, 'input'),
      outputPath,
      fillOutput: async (source, signal) => {
        const target = createWriteStream(outputPath, {
          flags: 'wx',
          mode: 0o600,
        });
        await pipeline(source, target, { signal });
        return target.bytesWritten;
      },
      openOutput: async () => {
        try {
          return (await open(outputPath, 'r')).createReadStream();
        } catch (error) {
          this.logger.error(`temp.unavailable op=open code=${codeOf(error)}`);
          throw tempUnavailable();
        }
      },
      dispose,
    };
  }

  /** Deletes workspaces older than STALE_AFTER_MS. Returns how many. Never throws. */
  async sweep(now = Date.now()): Promise<number> {
    let removed = 0;
    try {
      await this.ensureRoot();
      for (const entry of await readdir(this.root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith(PREFIX)) continue;
        const directory = join(this.root, entry.name);
        const { mtimeMs } = await stat(directory);
        if (now - mtimeMs > STALE_AFTER_MS) {
          await this.remove(directory);
          removed++;
        }
      }
    } catch (error) {
      // Not fatal: the rest of the API works without this directory, and create() reports 503 itself.
      this.logger.warn(`temp.sweep_failed code=${codeOf(error)}`);
    }
    if (removed > 0) this.logger.log(`temp.swept count=${removed}`);
    return removed;
  }

  /**
   * Creates the root, or checks an existing one. The default root sits in the shared system temp
   * directory, where any local user could have created it first, open to themselves or as a link to
   * another place. So: a real directory, owned by us, closed to everyone else.
   */
  private async ensureRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await lstat(this.root); // lstat: look at a link itself, don't follow it
    // getuid does not exist on Windows; there the owner check is skipped.
    const uid = process.getuid?.();
    if (!info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
      throw Object.assign(new Error('temp root is not ours'), {
        code: 'untrusted_root',
      });
    }
    if ((info.mode & 0o077) !== 0) {
      await chmod(this.root, 0o700);
    }
  }

  private async remove(directory: string): Promise<void> {
    try {
      // `force`: already gone is fine.
      await rm(directory, { recursive: true, force: true });
    } catch (error) {
      // The response is already decided; the next startup sweep takes what is left.
      this.logger.warn(`temp.cleanup_failed code=${codeOf(error)}`);
    }
  }
}
