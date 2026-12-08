import type { PermissionPair } from './decorators/require-permission.decorator';
import {
  RouteDeclarationMeta,
  validateDeclaration,
} from './route-declarations';

const pair = (permission = 'users', action = 'read'): PermissionPair => ({
  permission,
  action,
});

const meta = (
  overrides: Partial<RouteDeclarationMeta> = {},
): RouteDeclarationMeta => ({ isPublic: false, pairs: [], ...overrides });

describe('validateDeclaration', () => {
  describe('valid declarations (authorization doc 1.3.2 table)', () => {
    it('public only', () => {
      expect(validateDeclaration(meta({ isPublic: true }))).toEqual({
        valid: true,
        declaration: { kind: 'public' },
      });
    });

    it('exactly one pair → protected', () => {
      expect(validateDeclaration(meta({ pairs: [pair()] }))).toEqual({
        valid: true,
        declaration: { kind: 'protected', requirement: pair() },
      });
    });

    it('a receipt alone → no fallback pair', () => {
      expect(
        validateDeclaration(meta({ receiptHeader: 'Deletion-Receipt' })),
      ).toEqual({
        valid: true,
        declaration: {
          kind: 'receipt',
          header: 'Deletion-Receipt',
          fallback: null,
        },
      });
    });

    it('a receipt with one pair → the pair is the fallback', () => {
      expect(
        validateDeclaration(
          meta({
            receiptHeader: 'Deletion-Receipt',
            pairs: [pair('users', 'delete')],
          }),
        ),
      ).toEqual({
        valid: true,
        declaration: {
          kind: 'receipt',
          header: 'Deletion-Receipt',
          fallback: pair('users', 'delete'),
        },
      });
    });
  });

  describe('invalid structure', () => {
    it('nothing declared → missing', () => {
      expect(validateDeclaration(meta())).toEqual({
        valid: false,
        reason: 'missing',
      });
    });

    it.each([
      ['a pair', { pairs: [pair()] }],
      ['a receipt', { receiptHeader: 'Deletion-Receipt' }],
      ['a receipt and a pair', { receiptHeader: 'X-R', pairs: [pair()] }],
      [
        'an invalid pair (structure is checked first)',
        { pairs: [pair('Users')] },
      ],
    ])('public together with %s → public_with_requirement', (_, extra) => {
      expect(validateDeclaration(meta({ isPublic: true, ...extra }))).toEqual({
        valid: false,
        reason: 'public_with_requirement',
      });
    });

    it.each([
      ['two pairs', {}],
      ['a receipt and two pairs', { receiptHeader: 'Deletion-Receipt' }],
    ])('%s → multiple_pairs', (_, extra) => {
      expect(
        validateDeclaration(
          meta({
            pairs: [pair('users', 'read'), pair('users', 'list')],
            ...extra,
          }),
        ),
      ).toEqual({ valid: false, reason: 'multiple_pairs' });
    });
  });

  describe('names (RBAC format ^[a-z][a-z0-9._-]{0,63}$)', () => {
    it.each([
      ['a', 'b'],
      ['users', 'read_any'],
      ['users.v2', 'read-all'],
      ['a'.repeat(64), 'b'.repeat(64)],
    ])('%s@%s is valid', (permission, action) => {
      expect(
        validateDeclaration(meta({ pairs: [pair(permission, action)] })),
      ).toMatchObject({ valid: true });
    });

    it.each([
      ['Users', 'read'],
      ['users', 'Read'],
      ['', 'read'],
      ['users', ''],
      ['1users', 'read'],
      ['_users', 'read'],
      [' users', 'read'],
      ['users@read', 'read'],
      ['a'.repeat(65), 'read'],
      ['users', 'a'.repeat(65)],
    ])('"%s"@"%s" → invalid_name', (permission, action) => {
      expect(
        validateDeclaration(meta({ pairs: [pair(permission, action)] })),
      ).toEqual({ valid: false, reason: 'invalid_name' });
    });

    it('the fallback pair of a receipt is checked too', () => {
      expect(
        validateDeclaration(
          meta({ receiptHeader: 'Deletion-Receipt', pairs: [pair('Users')] }),
        ),
      ).toEqual({ valid: false, reason: 'invalid_name' });
    });
  });

  describe('receipt header name', () => {
    it.each(['', 'Deletion Receipt', 'Deletion:Receipt', 'X'.repeat(65)])(
      '"%s" → invalid_header',
      (receiptHeader) => {
        expect(validateDeclaration(meta({ receiptHeader }))).toEqual({
          valid: false,
          reason: 'invalid_header',
        });
      },
    );
  });
});
