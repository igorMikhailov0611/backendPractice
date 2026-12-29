import { IMAGE_DIRECTIONS } from '../images/image-formats';
import { TEXT_DIRECTIONS } from '../text/text-formats';
import type {
  TransformationStatus,
  TransformationType,
} from './transformation.entity';

/** Everything that decides which rows a walk through the history returns. `null` = no such filter. */
export interface HistoryQuery {
  limit: number;
  type: TransformationType | null;
  sourceFormat: string | null;
  targetFormat: string | null;
  status: TransformationStatus | null;
  /** Inclusive. */
  createdAtFrom: string | null;
  /** Exclusive: two neighbouring periods never both contain a row. */
  createdAtTo: string | null;
}

const DIRECTIONS = [...TEXT_DIRECTIONS, ...IMAGE_DIRECTIONS];
/** From the registered directions, like `/formats`: a filter accepts exactly what can occur. */
export const HISTORY_SOURCE_FORMATS = [
  ...new Set(DIRECTIONS.map(({ source }) => source)),
];
export const HISTORY_TARGET_FORMATS = [
  ...new Set(DIRECTIONS.map(({ target }) => target)),
];

/** Year 0000 is refused: JavaScript knows it, Postgres does not, and that would be a 500. */
const UTC = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/**
 * A UTC time in one spelling (`…:00Z` → `…:00.000Z`), or null when it is not one. JavaScript turns
 * 30 February into 2 March without an error, so the result is compared with what was sent.
 */
export function canonicalUtc(value: string): string | null {
  if (!UTC.test(value)) return null;
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) return null;
  const canonical = time.toISOString();
  return canonical.slice(0, 19) === value.slice(0, 19) ? canonical : null;
}
