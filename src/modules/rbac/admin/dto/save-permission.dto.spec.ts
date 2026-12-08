import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { SavePermissionDto } from './save-permission.dto';

/** Same steps as the global ValidationPipe: transform the plain body, then validate. */
const check = (body: Record<string, unknown>) => {
  const dto = plainToInstance(SavePermissionDto, body);
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, failed: errors.map((e) => e.property) };
};

const VALID = { name: 'reports', actions: ['read'] };

describe('SavePermissionDto', () => {
  it('accepts a valid body', () => {
    expect(check(VALID).failed).toEqual([]);
  });

  it('normalizes the name like a role name', () => {
    expect(check({ ...VALID, name: ' Reports ' }).dto.name).toBe('reports');
  });

  describe('actions', () => {
    it('trims and lowercases every action, keeping the order', () => {
      const { dto, failed } = check({
        ...VALID,
        actions: [' Read ', 'EXPORT'],
      });
      expect(failed).toEqual([]);
      expect(dto.actions).toEqual(['read', 'export']);
    });

    it.each([
      ['missing', undefined],
      ['not an array', 'read'],
      ['empty', []],
      ['a duplicate', ['read', 'read']],
      ['a duplicate after normalization', ['read', ' READ ']],
      ['an invalid action', ['read', '1bad']],
      ['an empty action', ['']],
      ['a non-string action', [42]],
      ['65 actions', Array.from({ length: 65 }, (_, i) => `a${i}`)],
    ])('rejects %s', (_label, actions) => {
      expect(check({ ...VALID, actions }).failed).toEqual(['actions']);
    });

    it('accepts exactly 64 actions', () => {
      const actions = Array.from({ length: 64 }, (_, i) => `a${i}`);
      expect(check({ ...VALID, actions }).failed).toEqual([]);
    });
  });
});
