import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { UserStatus } from '../entities/user.entity';
import {
  ListUsersQueryDto,
  toNormalizedListQuery,
} from './list-users-query.dto';

/** Same steps as the global ValidationPipe: transform the plain query, then validate. */
const check = async (query: Record<string, unknown>) => {
  const dto = plainToInstance(ListUsersQueryDto, query);
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, fields: errors.map((e) => e.property) };
};

const expectValid = async (query: Record<string, unknown>) => {
  const { dto, fields } = await check(query);
  expect(fields).toEqual([]);
  return dto;
};

describe('ListUsersQueryDto', () => {
  it('accepts an empty query (first page with defaults)', async () => {
    await expectValid({});
  });

  it('accepts every parameter at once', async () => {
    await expectValid({
      cursor: 'abc.def',
      limit: '50',
      searchBy: 'email',
      q: 'adm',
      status: 'blocked',
      sort: 'id',
      order: 'asc',
    });
  });

  it('rejects an unknown parameter (whitelist)', async () => {
    expect((await check({ search: 'adm' })).fields).toEqual(['search']);
  });

  it.each(['cursor', 'limit', 'status', 'sort', 'order'])(
    'rejects a repeated %s (Fastify makes it an array)',
    async (field) => {
      expect((await check({ [field]: ['1', '2'] })).fields).toEqual([field]);
    },
  );

  it('rejects a repeated searchBy / q pair', async () => {
    const { fields } = await check({
      searchBy: ['email', 'id'],
      q: ['a', 'b'],
    });

    expect(fields).toEqual(['searchBy', 'q']);
  });

  describe('limit', () => {
    it.each(['1', '9', '10', '99', '100'])('accepts %s', async (limit) => {
      await expectValid({ limit });
    });

    it.each(['0', '101', '-1', '01', '+5', '1.5', '1e1', ' 5', '', 'ten'])(
      'rejects %p',
      async (limit) => {
        expect((await check({ limit })).fields).toEqual(['limit']);
      },
    );
  });

  describe.each([
    ['status', Object.values(UserStatus), ['Active', 'gone', '']],
    ['sort', ['createdAt', 'id'], ['created_at', 'email', 'CreatedAt']],
    ['order', ['asc', 'desc'], ['ASC', 'up', '']],
  ])('%s whitelist', (field, good, bad) => {
    it.each(good)('accepts %p', async (value) => {
      await expectValid({ [field]: value });
    });

    it.each(bad)('rejects %p', async (value) => {
      expect((await check({ [field]: value })).fields).toEqual([field]);
    });
  });

  describe('searchBy and q: both or neither', () => {
    it('rejects q without searchBy (q has no field rules to pass either)', async () => {
      expect((await check({ q: 'adm' })).fields).toEqual(['searchBy', 'q']);
    });

    it('rejects searchBy without q', async () => {
      expect((await check({ searchBy: 'email' })).fields).toEqual(['q']);
    });

    it('rejects an unknown searchBy, and its q with it', async () => {
      expect((await check({ searchBy: 'name', q: 'adm' })).fields).toEqual([
        'searchBy',
        'q',
      ]);
    });

    it.each(['id', 'email', 'displayName'])(
      'rejects an empty q for searchBy=%s',
      async (searchBy) => {
        expect((await check({ searchBy, q: '' })).fields).toEqual(['q']);
      },
    );
  });

  describe('searchBy=id', () => {
    it.each([
      ['one character', 'x'],
      ['a uuid', '0b7e7a3c-1f2d-4c5b-9a8e-6d5c4b3a2f10'],
      ['128 characters', 'a'.repeat(128)],
    ])('accepts %s', async (_label, q) => {
      await expectValid({ searchBy: 'id', q });
    });

    it('keeps q exactly as sent: no trim, no lowercase', async () => {
      const dto = await expectValid({ searchBy: 'id', q: 'AbC_1' });

      expect(dto.q).toBe('AbC_1');
    });

    it.each([
      ['129 characters', 'a'.repeat(129)],
      ['a space', 'ab c'],
      ['an edge space (not trimmed)', ' abc'],
      ['a %', 'ab%'],
      ['non-ASCII', 'абв'],
    ])('rejects %s', async (_label, q) => {
      expect((await check({ searchBy: 'id', q })).fields).toEqual(['q']);
    });
  });

  describe('searchBy=email', () => {
    it('trims and lowercases q', async () => {
      const dto = await expectValid({ searchBy: 'email', q: '  AdM@Ex ' });

      expect(dto.q).toBe('adm@ex');
    });

    it.each([
      ['3 characters', 'adm'],
      ['254 characters', 'a'.repeat(254)],
      ['SQL wildcards (escaped later, literal here)', 'a%_\\'],
    ])('accepts %s', async (_label, q) => {
      await expectValid({ searchBy: 'email', q });
    });

    it.each([
      ['2 characters', 'ad'],
      ['2 characters after trimming', '  ad  '],
      ['255 characters', 'a'.repeat(255)],
      ['an inner space', 'ad m'],
      ['a tab', 'ad\tm'],
      ['non-ASCII', 'адм'],
    ])('rejects %s', async (_label, q) => {
      expect((await check({ searchBy: 'email', q })).fields).toEqual(['q']);
    });
  });

  describe('searchBy=displayName', () => {
    it('trims and NFC-normalizes q, keeping its case', async () => {
      const decomposed = ' Jose\u0301 ';
      const dto = await expectValid({ searchBy: 'displayName', q: decomposed });

      expect(dto.q).toBe('Jos\u00e9');
    });

    it.each([
      ['3 code points incl. an emoji (4 UTF-16 units)', 'Ёж😀'],
      ['80 code points', 'я'.repeat(80)],
      ['an inner space', 'Ada L'],
    ])('accepts %s', async (_label, q) => {
      await expectValid({ searchBy: 'displayName', q });
    });

    it.each([
      ['2 code points', 'Ад'],
      ['2 code points that are 3 before NFC', 'e\u0301x'],
      ['81 code points', 'я'.repeat(81)],
      ['a C0 control', 'Ad\u0000a'],
      ['DEL', 'Ad\u007Fa'],
      ['a C1 control', 'Ad\u0085a'],
    ])('rejects %s', async (_label, q) => {
      expect((await check({ searchBy: 'displayName', q })).fields).toEqual([
        'q',
      ]);
    });
  });
});

describe('toNormalizedListQuery', () => {
  const normalize = async (query: Record<string, unknown>) =>
    toNormalizedListQuery(await expectValid(query));

  it('applies the defaults: limit 20, createdAt, desc, no search, no status', async () => {
    expect(await normalize({})).toEqual({
      limit: 20,
      sort: 'createdAt',
      order: 'desc',
    });
  });

  it('converts limit to a number and keeps the normalized q', async () => {
    expect(
      await normalize({
        limit: '7',
        searchBy: 'email',
        q: ' ADM ',
        status: 'deleting',
        sort: 'id',
        order: 'asc',
      }),
    ).toEqual({
      limit: 7,
      searchBy: 'email',
      q: 'adm',
      status: UserStatus.Deleting,
      sort: 'id',
      order: 'asc',
    });
  });

  it('gives the same result for an explicit default and an absent one (stable queryTag)', async () => {
    expect(
      await normalize({ limit: '20', sort: 'createdAt', order: 'desc' }),
    ).toEqual(await normalize({}));
  });
});
