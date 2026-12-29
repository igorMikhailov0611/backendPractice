import { writeFileSync } from 'node:fs';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';

import { type Transformer, TransformFailure } from '../transformer';
import { startChild } from './child-runtime';

/** Test only: the real child runtime with converters that misbehave on purpose. `source` picks one. */
const FAKES: Record<string, Transformer['transform']> = {
  copy: async (input, _params, output) => {
    await pipeline(input, output);
    return { width: 7 };
  },
  env: async (_input, _params, output) => {
    output.end(JSON.stringify(process.env));
    await Promise.resolve();
  },
  refuse: async (input) => {
    await buffer(input);
    throw new TransformFailure('invalid_syntax');
  },
  bug: () => Promise.reject(new Error('secret file content')),
  crash: () => process.exit(3),
  // Announces its pid, then blocks its only thread: no message or timer inside can stop it.
  loop: (_input, params) => {
    writeFileSync(String(params.pidFile), String(process.pid));
    for (;;);
  },
  // Half a result on disk, then stuck like `loop`.
  stall: async (_input, _params, output) => {
    output.write('half a result');
    await new Promise((resolve) => setTimeout(resolve, 100)); // let it reach the disk
    for (;;);
  },
  memory: () => {
    const hog: number[][] = [];
    for (;;) hog.push(new Array<number>(1_000_000).fill(hog.length));
  },
};

startChild((source) =>
  source in FAKES ? { transform: FAKES[source] } : undefined,
);
