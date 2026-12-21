import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { UserIdParamDto } from './user-id-param.dto';

/** Same steps as the global ValidationPipe: transform the plain params, then validate. */
const check = async (params: Record<string, unknown>) => {
  const dto = plainToInstance(UserIdParamDto, params);
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, fields: errors.map((e) => e.property) };
};

describe('UserIdParamDto', () => {
  it.each([
    ['a lowercase UUID', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    ['an UPPERCASE UUID', 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'],
    ['a non-UUID in the allowed alphabet', 'not_a-uuid42'],
    ['one character', 'x'],
    ['exactly 128 characters', 'a'.repeat(128)],
  ])('accepts %s', async (_name, userId) => {
    const { fields } = await check({ userId });

    expect(fields).toEqual([]);
  });

  it('keeps the value exactly as sent (no lowercasing)', async () => {
    const { dto } = await check({ userId: 'AbC_1' });

    expect(dto.userId).toBe('AbC_1');
  });

  it.each([
    ['an empty string', ''],
    ['129 characters', 'a'.repeat(129)],
    ['a dot', 'a.b'],
    ['a space', 'a b'],
    ['a leading space', ' abc'],
    ['a trailing newline', 'abc\n'],
    ['a slash', 'a/b'],
    ['path traversal', '..'],
    ['percent-encoding leftovers', 'a%20b'],
    ['a non-ASCII letter', 'usér'],
    ['a Cyrillic look-alike', 'аdmin'],
  ])('rejects %s', async (_name, userId) => {
    const { fields } = await check({ userId });

    expect(fields).toEqual(['userId']);
  });

  it('rejects a missing userId', async () => {
    const { fields } = await check({});

    expect(fields).toEqual(['userId']);
  });
});
