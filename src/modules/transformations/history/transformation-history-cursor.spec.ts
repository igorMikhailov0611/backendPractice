import {
  decodeHistoryCursor,
  encodeHistoryCursor,
} from './transformation-history-cursor';
import type { HistoryQuery } from './transformation-history-query';
import {
  TransformationStatus,
  TransformationType,
} from './transformation.entity';

const POSITION = {
  createdAt: '2026-12-29T10:00:00.123456Z',
  id: '0b7e7a3c-1f2d-4c5b-9a8e-6d5c4b3a2f10',
};
const QUERY: HistoryQuery = {
  limit: 20,
  type: null,
  sourceFormat: null,
  targetFormat: null,
  status: null,
  createdAtFrom: null,
  createdAtTo: null,
};
const FULL: HistoryQuery = {
  limit: 100,
  type: TransformationType.Image,
  sourceFormat: 'jpeg',
  targetFormat: 'jpeg',
  status: TransformationStatus.Success,
  createdAtFrom: '2026-01-01T00:00:00.000Z',
  createdAtTo: '2026-12-31T00:00:00.000Z',
};

const pack = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');
const invalid = expect.objectContaining({
  status: 400,
  code: 'invalid_cursor',
}) as Error;

describe('transformation history cursor', () => {
  it.each([
    ['no filter', QUERY],
    ['every filter', FULL],
  ])('gives back its position, microseconds included (%s)', (_name, query) => {
    const cursor = encodeHistoryCursor(POSITION, query);

    expect(decodeHistoryCursor(cursor, query)).toEqual(POSITION);
  });

  it('contains the version, the position and every filter, absent ones as null', () => {
    const cursor = encodeHistoryCursor(POSITION, QUERY);

    expect(JSON.parse(Buffer.from(cursor, 'base64url').toString())).toEqual({
      v: 1,
      ...POSITION,
      query: QUERY,
    });
  });

  it.each(Object.keys(QUERY) as (keyof HistoryQuery)[])(
    'is refused when %s has changed, was added or was removed',
    (key) => {
      const changed = { ...QUERY, [key]: FULL[key] };

      expect(() =>
        decodeHistoryCursor(encodeHistoryCursor(POSITION, QUERY), changed),
      ).toThrow(invalid);
      expect(() =>
        decodeHistoryCursor(encodeHistoryCursor(POSITION, changed), QUERY),
      ).toThrow(invalid);
    },
  );

  const valid = { v: 1, ...POSITION, query: QUERY };
  const cursor = pack(valid);
  it.each([
    ['empty', ''],
    ['not base64url', '***'],
    ['not JSON', Buffer.from('hello').toString('base64url')],
    ['null', pack(null)],
    ['a number', pack(5)],
    ['too long', 'A'.repeat(1025)],
    ['cut off', cursor.slice(0, -4)],
    ['with ignored characters', `${cursor}.`],
    ['of another version', pack({ ...valid, v: 2 })],
    ['with an extra key', pack({ ...valid, userId: 'x' })],
    ['without an id', pack({ ...valid, id: undefined })],
    ['with an id that is no UUID', pack({ ...valid, id: "1' OR '1'='1" })],
    ['with a time that is no string', pack({ ...valid, createdAt: 5 })],
    [
      'with a day that does not exist',
      pack({ ...valid, createdAt: '2026-02-30T10:00:00.000000Z' }),
    ],
    [
      'with the year 0000, unknown to Postgres',
      pack({ ...valid, createdAt: '0000-01-01T00:00:00.000000Z' }),
    ],
    ['without a query', pack({ ...valid, query: undefined })],
  ])('%s → 400 invalid_cursor', (_name, raw) => {
    expect(() => decodeHistoryCursor(raw, QUERY)).toThrow(invalid);
  });
});
