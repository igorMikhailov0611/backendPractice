import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { SaveGrantDto } from './save-grant.dto';

/** Same steps as the global ValidationPipe: transform the plain body, then validate. */
const check = (body: Record<string, unknown>) => {
  const dto = plainToInstance(SaveGrantDto, body);
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, failed: errors.map((e) => e.property) };
};

const VALID = {
  roleId: '6f1c2b8e-3a4d-4e5f-9a7b-1c2d3e4f5a6b',
  permissionId: '0a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d',
};

describe('SaveGrantDto', () => {
  it.each([
    ['actions omitted', VALID],
    ['actions empty', { ...VALID, actions: [] }],
    ['actions null', { ...VALID, actions: null }],
  ])('accepts %s (= all actions)', (_label, body) => {
    expect(check(body).failed).toEqual([]);
  });

  it('normalizes explicit actions', () => {
    const { dto, failed } = check({ ...VALID, actions: [' Read ', 'LIST'] });
    expect(failed).toEqual([]);
    expect(dto.actions).toEqual(['read', 'list']);
  });

  it.each([
    ['a non-uuid roleId', { ...VALID, roleId: 'admin' }, 'roleId'],
    ['a missing permissionId', { roleId: VALID.roleId }, 'permissionId'],
    [
      'a duplicate after normalization',
      { ...VALID, actions: ['read', ' READ'] },
      'actions',
    ],
    ['an invalid action', { ...VALID, actions: ['1bad'] }, 'actions'],
    ['actions not an array', { ...VALID, actions: 'read' }, 'actions'],
    [
      '65 actions',
      { ...VALID, actions: Array.from({ length: 65 }, (_, i) => `a${i}`) },
      'actions',
    ],
    ['an unknown field', { ...VALID, allActions: true }, 'allActions'],
  ])('rejects %s', (_label, body, field) => {
    expect(check(body).failed).toEqual([field]);
  });
});
