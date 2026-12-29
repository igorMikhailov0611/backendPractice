import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { Injectable, Logger } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';

import { tempUnavailable } from './temp-workspace';

const FOLDER = 'kept';
/** Only names made by our own code: 64 hex characters and an extension. Never a client's file name. */
const NAME = /^[0-9a-f]{64}\.[a-z]{1,8}$/;

export interface KeptFile {
  name: string;
  /** Since the content was written. */
  ageMs: number;
}

/**
 * `missing`: the file is gone for good. `unavailable`: it cannot be read right now (permissions, disk), so
 * it must not be given up.
 */
export type KeptRead =
  | { status: 'found'; bytes: Buffer }
  | { status: 'missing' }
  | { status: 'unavailable' };

const codeOf = (error: unknown): string =>
  (error as NodeJS.ErrnoException)?.code ?? 'unknown';

/**
 * Finished files that outlive their request and wait for a background upload. They are on disk, not in
 * memory, so a restart does not lose them. Neither the request's cleanup nor the startup sweep of
 * TempWorkspaces touches this folder: whoever keeps a file must remove it.
 *
 * Inside TRANSFORM_TEMP_DIR, so on the same disk as the workspaces: keeping a file is then a rename,
 * instant and all-or-nothing whatever its size.
 */
@Injectable()
export class KeptFiles {
  private readonly logger = new Logger(KeptFiles.name);
  private readonly folder: string;

  constructor(config: ConfigService) {
    this.folder = join(resolve(config.get('TRANSFORM_TEMP_DIR')), FOLDER);
  }

  /**
   * Moves a file out of its workspace. A stream that is already open on it keeps working: it holds the
   * file itself, not its name.
   * @throws ApiException 503
   */
  async keep(path: string, name: string): Promise<void> {
    try {
      await mkdir(this.folder, { recursive: true, mode: 0o700 });
      await rename(path, this.pathOf(name));
    } catch (error) {
      this.logger.error(`temp.unavailable op=keep code=${codeOf(error)}`);
      throw tempUnavailable();
    }
  }

  /** Never throws: an unreadable folder is logged and gives an empty list. */
  async list(now = Date.now()): Promise<KeptFile[]> {
    const files: KeptFile[] = [];
    try {
      for (const name of await readdir(this.folder)) {
        if (!NAME.test(name)) continue;
        const { mtimeMs } = await stat(this.pathOf(name));
        files.push({ name, ageMs: now - mtimeMs });
      }
    } catch (error) {
      // ENOENT: nothing was ever kept, or another process removed the file just now.
      if (codeOf(error) !== 'ENOENT') {
        this.logger.warn(`temp.kept_failed op=list code=${codeOf(error)}`);
      }
    }
    return files;
  }

  /** Never throws for a file problem. */
  async read(name: string): Promise<KeptRead> {
    // Cannot exist. Not an exception: one bad name must not stop a job that works through many.
    if (!NAME.test(name)) return { status: 'missing' };
    try {
      return { status: 'found', bytes: await readFile(this.pathOf(name)) };
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return { status: 'missing' };
      this.logger.warn(`temp.kept_failed op=read code=${codeOf(error)}`);
      return { status: 'unavailable' };
    }
  }

  /** Never throws. Already gone is fine; what could not be removed is still in the next `list`. */
  async remove(name: string): Promise<void> {
    try {
      await rm(this.pathOf(name), { force: true });
    } catch (error) {
      this.logger.warn(`temp.kept_failed op=remove code=${codeOf(error)}`);
    }
  }

  private pathOf(name: string): string {
    if (!NAME.test(name)) throw new Error('not the name of a kept file');
    return join(this.folder, name);
  }
}
