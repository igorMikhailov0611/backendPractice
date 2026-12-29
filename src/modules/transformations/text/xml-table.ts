import { TransformFailure } from '../transformer';
import { type Table, tableOf } from './text-document';

const mismatch = () => new TransformFailure('structure_mismatch');

/**
 * The one XML shape that is a table (text doc "CSV"):
 * `<rows><row><field name="column">value</field>…</row>…</rows>`. Anything extra is refused, because
 * CSV would lose it.
 */
export function xmlToTable(value: unknown): Table {
  const { rows } = only(value, ['rows']);
  const { row } = only(rows, ['row']);
  return tableOf(listOf(row), (item) => {
    const cells = new Map<string, unknown>();
    for (const field of listOf(only(item, ['field']).field)) {
      const cell = only(field, ['@name', '#text']);
      const name = cell['@name'];
      if (typeof name !== 'string' || cells.has(name)) throw mismatch();
      cells.set(name, cell['#text'] ?? '');
    }
    return cells;
  });
}

/** One element is read as itself, several as a list. */
const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [value];

/** `value` as an object that has no keys but these. */
function only<K extends string>(
  value: unknown,
  keys: readonly K[],
): Partial<Record<K, unknown>> {
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.keys(value).some((key) => !keys.includes(key as K))
  ) {
    throw mismatch();
  }
  return value;
}
