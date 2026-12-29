import { fork } from 'node:child_process';
import { extname, join } from 'node:path';

import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';

import type { TransformErrorCode } from '../transformer';
import {
  type ConversionJob,
  type ConversionResult,
  failed,
  parseResult,
} from './conversion-job';

/** JS heap of one child, in MB. A document that needs more ends that child, not the API. */
const CHILD_HEAP_MB = 512;
/**
 * Formats whose library needs more: `yaml` keeps every token and node, about 1.1 GB for a 10 MB file.
 * A cap, not a reservation: small files stay small.
 */
const FORMAT_HEAP_MB: Readonly<Record<string, number>> = { yaml: 2048 };

const heapFor = (...formats: string[]) =>
  Math.max(...formats.map((name) => FORMAT_HEAP_MB[name] ?? CHILD_HEAP_MB));

/** `.ts` under Jest, `.js` in dist: the child file has the same extension as this one. */
const EXTENSION = extname(__filename);
const TS_HOOKS = [
  '-r',
  'ts-node/register/transpile-only',
  '-r',
  'tsconfig-paths/register',
];

/**
 * Runs each conversion in its own short-lived process (common doc 1.6: "the call is moved to a separate
 * thread or pool").
 *
 * WHY a process: conversion is CPU work, and on the main thread it would freeze every other request.
 * A worker thread solves that, but cannot be stopped inside native code. The OS can always stop a
 * process, and a crash or a full heap ends only that process.
 *
 * At most TRANSFORM_MAX_CONCURRENCY run at once; TRANSFORM_QUEUE_LIMIT more wait their turn, first come
 * first served. One deadline covers waiting AND running: it is the client who waits.
 */
@Injectable()
export class ConversionRunner implements OnModuleDestroy {
  private readonly logger = new Logger(ConversionRunner.name);
  /** One per job, waiting or running. */
  private readonly active = new Set<AbortController>();
  private closed = false;
  /** Each entry starts one waiting job. */
  private readonly waiting: (() => void)[] = [];
  private running = 0;

  /** Overridden in tests with a child that has fake converters. */
  protected readonly childPath: string = join(
    __dirname,
    `conversion-child${EXTENSION}`,
  );

  constructor(private readonly config: ConfigService) {}

  /**
   * Resolves only once the child is gone, so its files are final and safe to delete. Never rejects.
   * @param clientGone aborted when the client disconnects: no work for an answer nobody reads.
   */
  async run(
    job: Omit<ConversionJob, 'maxOutputBytes'>,
    clientGone?: AbortSignal,
  ): Promise<ConversionResult> {
    // One signal with the failure code as its reason, for both ways to be stopped.
    const stop = new AbortController();
    const onGone = () => stop.abort('client_aborted');
    if (clientGone?.aborted) onGone();
    if (this.closed) stop.abort('engine_failed');
    this.active.add(stop);
    clientGone?.addEventListener('abort', onGone, { once: true });
    const deadline = setTimeout(
      () => stop.abort('timeout'),
      Number(this.config.get('TRANSFORM_TIMEOUT_MS')),
    );

    try {
      const refused = await this.acquireSlot(stop.signal);
      if (refused) return failed(refused);
      try {
        return await this.runChild(
          {
            ...job,
            maxOutputBytes: Number(
              this.config.get('TRANSFORM_MAX_OUTPUT_BYTES'),
            ),
          },
          stop.signal,
        );
      } finally {
        this.releaseSlot();
      }
    } finally {
      this.active.delete(stop);
      clearTimeout(deadline);
      clientGone?.removeEventListener('abort', onGone);
    }
  }

  /**
   * `app.close()`: no child outlives the app. Waiting jobs are stopped too, or each freed slot would
   * start the next one during the shutdown.
   */
  onModuleDestroy(): void {
    this.closed = true;
    for (const stop of this.active) stop.abort('engine_failed');
  }

  /** @returns null with a slot taken, or why there is none. */
  private acquireSlot(stop: AbortSignal): Promise<TransformErrorCode | null> {
    if (stop.aborted) {
      return Promise.resolve(stop.reason as TransformErrorCode);
    }
    if (this.running < Number(this.config.get('TRANSFORM_MAX_CONCURRENCY'))) {
      this.running++;
      return Promise.resolve(null);
    }
    if (
      this.waiting.length >= Number(this.config.get('TRANSFORM_QUEUE_LIMIT'))
    ) {
      return Promise.resolve('engine_busy');
    }
    return new Promise((resolve) => {
      const start = () => {
        stop.removeEventListener('abort', leave);
        resolve(null);
      };
      const leave = () => {
        this.waiting.splice(this.waiting.indexOf(start), 1);
        resolve(stop.reason as TransformErrorCode);
      };
      this.waiting.push(start);
      stop.addEventListener('abort', leave, { once: true });
    });
  }

  /** Hands the slot straight to the next in line, so a newcomer cannot jump the queue. */
  private releaseSlot(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running--;
  }

  private runChild(
    job: ConversionJob,
    stop: AbortSignal,
  ): Promise<ConversionResult> {
    return new Promise((resolve) => {
      let result: ConversionResult | undefined;

      const child = fork(this.childPath, [], {
        // Empty, never `process.env`: the child opens strangers' files and must not hold our keys.
        env: {},
        // Explicit, so flags of the API process (e.g. --inspect) are not inherited.
        execArgv: [
          `--max-old-space-size=${heapFor(job.source, job.target)}`,
          ...(EXTENSION === '.ts' ? TS_HOOKS : []),
        ],
        // Libraries may print pieces of the file: nothing the child prints reaches our logs.
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });

      const onStop = () => {
        result ??= failed(stop.reason as TransformErrorCode);
        child.kill('SIGKILL');
      };
      const finish = () => {
        stop.removeEventListener('abort', onStop);
        resolve(result ?? failed('engine_failed'));
      };

      child.once('message', (message) => {
        result ??= parseResult(message);
        // Its file is closed and its work is done; do not wait for libraries to wind down.
        child.kill('SIGKILL');
      });
      child.once('exit', (code, signal) => {
        if (!result) {
          this.logger.error(
            `transformation.engine_crashed exit=${code ?? 'none'} signal=${signal ?? 'none'}`,
          );
        }
        finish();
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        this.logger.error(
          `transformation.engine_error code=${error.code ?? 'unknown'}`,
        );
        // Could not start: no `exit` will follow. After a start, `exit` settles it.
        if (child.pid === undefined) finish();
      });

      stop.addEventListener('abort', onStop, { once: true });
      if (stop.aborted) onStop();
      // The callback takes a send error (the child died first); `exit` reports that case.
      else child.send(job, () => undefined);
    });
  }
}
