import type { TransformerLoader } from './child-runtime';

/**
 * Pair → converter, child process only. Empty until step B1 adds CSV and JSON; `engine_failed` is the
 * answer for a pair that is missing here.
 */
export const loadTransformer: TransformerLoader = () => undefined;
