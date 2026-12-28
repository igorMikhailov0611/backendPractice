import { createReadStream, createWriteStream } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { TransformFailure, type Transformer } from '../transformer';
import {
  type ConversionJob,
  type ConversionResult,
  failed,
} from './conversion-job';

/** Finds the converter for a pair. Loads its library only now, so a CSV job never pays for sharp. */
export type TransformerLoader = (
  source: string,
  target: string,
) => Transformer | undefined;

/** Runs one conversion from file to file. Never throws: every failure is a safe code. */
export async function executeJob(
  job: ConversionJob,
  load: TransformerLoader,
): Promise<ConversionResult> {
  try {
    const transformer = load(job.source, job.target);
    if (!transformer) return failed('engine_failed');

    let size = 0;
    const output = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        if (size > job.maxOutputBytes) {
          done(new TransformFailure('output_too_large'));
        } else {
          done(null, chunk);
        }
      },
    });
    // Runs next to the conversion, not after it: the result goes to disk as it is produced.
    // `wx`: never overwrite or follow something already at that path. 0600: owner only.
    const saved = pipeline(
      output,
      createWriteStream(job.outputPath, { flags: 'wx', mode: 0o600 }),
    );

    const convert = async () => {
      try {
        const facts = await transformer.transform(
          createReadStream(job.inputPath),
          job.params,
          output,
        );
        // A converter that forgot to end its output would leave `saved` waiting for ever.
        if (!output.writableEnded) output.end();
        return facts;
      } catch (error) {
        output.destroy(error as Error);
        throw error;
      }
    };

    // `all` rejects on the FIRST failure: the size limit is noticed on the saving side.
    const [facts] = await Promise.all([convert(), saved]);
    return { ok: true, size, facts: facts ?? {} };
  } catch (error) {
    return failed(
      error instanceof TransformFailure ? error.code : 'engine_failed',
    );
  }
}

/**
 * The child's whole life: receive one job, run it, report, get killed by the parent. `disconnect`
 * means the parent is gone, and nobody would ever read the result.
 */
export function startChild(load: TransformerLoader): void {
  process.once('disconnect', () => process.exit());
  process.once('message', (job) => {
    void executeJob(job as ConversionJob, load).then((result) =>
      process.send?.(result),
    );
  });
}
