import {
  TRANSFORM_ERROR_CODES,
  type TransformErrorCode,
  type TransformFacts,
  type TransformParams,
} from '../transformer';

/** What the API process sends to the child. Plain JSON. */
export interface ConversionJob {
  source: string;
  target: string;
  params: TransformParams;
  inputPath: string;
  /** Created by the child; must not exist yet. */
  outputPath: string;
  maxOutputBytes: number;
}

/** What comes back, from the child and from the runner alike. */
export type ConversionResult =
  | { ok: true; size: number; facts: TransformFacts }
  | { ok: false; code: TransformErrorCode };

export const failed = (code: TransformErrorCode): ConversionResult => ({
  ok: false,
  code,
});

/**
 * Checks a message from the child. The child has just parsed a stranger's file, so its words are input
 * too: the code goes into the database and the size into a header.
 */
export function parseResult(message: unknown): ConversionResult {
  const result = message as Partial<{
    ok: boolean;
    size: number;
    facts: Record<string, unknown>;
    code: TransformErrorCode;
  }> | null;

  if (result?.ok === true && Number.isSafeInteger(result.size)) {
    const facts = Object.entries(result.facts ?? {}).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number',
    );
    return { ok: true, size: result.size!, facts: Object.fromEntries(facts) };
  }
  if (result?.ok === false && TRANSFORM_ERROR_CODES.includes(result.code!)) {
    return failed(result.code!);
  }
  return failed('engine_failed');
}
