import { createValidationPipe } from '@/core/http/validation.pipe';

import { HistoryQueryDto, toHistoryQuery } from './history-query.dto';

const parse = async (query: Record<string, unknown>) =>
  toHistoryQuery(
    (await createValidationPipe().transform(query, {
      type: 'query',
      metatype: HistoryQueryDto,
    })) as HistoryQueryDto,
  );

describe('HistoryQueryDto', () => {
  it('nothing sent → 20 per page, no filter', async () => {
    expect(await parse({})).toEqual({
      limit: 20,
      type: null,
      sourceFormat: null,
      targetFormat: null,
      status: null,
      createdAtFrom: null,
      createdAtTo: null,
    });
  });

  it('every filter; a time gets one spelling, so the cursor of `…00Z` also fits `…00.000Z`', async () => {
    expect(
      await parse({
        limit: '100',
        type: 'image',
        sourceFormat: 'svg',
        targetFormat: 'jpeg',
        status: 'error',
        createdAtFrom: '2026-01-01T00:00:00Z',
        createdAtTo: '2026-01-01T00:00:00.5Z',
      }),
    ).toEqual({
      limit: 100,
      type: 'image',
      sourceFormat: 'svg',
      targetFormat: 'jpeg',
      status: 'error',
      createdAtFrom: '2026-01-01T00:00:00.000Z',
      createdAtTo: '2026-01-01T00:00:00.500Z',
    });
  });

  it.each([
    ['type', 'text'],
    ['sourceFormat', 'pdf'],
    ['sourceFormat', 'CSV'],
    ['targetFormat', 'svg'], // only ever a source
    ['status', 'pending'],
    ['status', ''],
    ['status', ['success', 'error']],
    ['createdAtFrom', '2026-01-01'],
    ['createdAtFrom', '2026-01-01T00:00:00'], // no zone
    ['createdAtFrom', '2026-01-01T00:00:00+02:00'],
    ['createdAtFrom', '2026-02-30T00:00:00Z'],
    ['createdAtFrom', '2026-13-01T00:00:00Z'],
    ['createdAtFrom', '0000-01-01T00:00:00Z'],
    ['createdAtTo', ''],
    ['createdAtTo', ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z']],
  ])('%s=%j → 400', async (key, value) => {
    await expect(parse({ [key]: value })).rejects.toMatchObject({
      status: 400,
      code: 'bad_request',
    });
  });

  it.each([
    ['equal', '2026-01-01T00:00:00Z'],
    ['earlier', '2025-12-31T23:59:59.999Z'],
  ])('createdAtTo %s → 400', async (_name, createdAtTo) => {
    await expect(
      parse({ createdAtFrom: '2026-01-01T00:00:00.000Z', createdAtTo }),
    ).rejects.toMatchObject({
      details: ['createdAtTo must be later than createdAtFrom'],
    });
  });
});
