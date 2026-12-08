import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { ReplaceUserRolesDto } from './replace-user-roles.dto';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

const check = async (body: object) => {
  const dto = plainToInstance(ReplaceUserRolesDto, body);
  const errors = await validate(dto);
  return { dto, errors };
};

describe('ReplaceUserRolesDto', () => {
  it('accepts an empty array (remove every role)', async () => {
    const { errors } = await check({ roleIds: [] });
    expect(errors).toHaveLength(0);
  });

  it('accepts unique UUIDs and lowercases them', async () => {
    const { dto, errors } = await check({ roleIds: [A.toUpperCase(), B] });
    expect(errors).toHaveLength(0);
    expect(dto.roleIds).toEqual([A, B]);
  });

  it.each([
    ['missing roleIds', {}],
    ['roleIds not an array', { roleIds: A }],
    ['a non-UUID item', { roleIds: [A, 'admin'] }],
    ['a non-string item', { roleIds: [42] }],
    ['an exact duplicate', { roleIds: [A, A] }],
    [
      'a duplicate that differs only in case',
      { roleIds: [A, A.toUpperCase()] },
    ],
  ])('rejects %s (→ 400)', async (_label, body) => {
    const { errors } = await check(body);
    expect(errors.length).toBeGreaterThan(0);
  });
});
