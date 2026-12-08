import { UserStatus } from '@/modules/users/entities/user.entity';

import {
  BootstrapState,
  decideBootstrap,
  SEED_PERMISSIONS,
  SEED_ROLES,
} from './rbac-bootstrap';

const ADMIN_ID = '6f1c2d3e-0000-4000-8000-000000000042';

const state = (overrides: Partial<BootstrapState> = {}): BootstrapState => ({
  rbacEmpty: true,
  adminUserId: ADMIN_ID,
  adminUserStatus: UserStatus.Active,
  ...overrides,
});

describe('decideBootstrap (rbac doc 1.1)', () => {
  it('empty RBAC + an existing active user → run', () => {
    expect(decideBootstrap(state())).toEqual({ run: true });
  });

  describe('already initialized: "runs once", "a repeated run does not reassign roles"', () => {
    it('non-empty RBAC → already_initialized', () => {
      expect(decideBootstrap(state({ rbacEmpty: false }))).toEqual({
        run: false,
        reason: 'already_initialized',
      });
    });

    it('wins over every other reason: the variable is normally unset after the first start', () => {
      expect(
        decideBootstrap(
          state({ rbacEmpty: false, adminUserId: '', adminUserStatus: null }),
        ),
      ).toEqual({ run: false, reason: 'already_initialized' });
    });
  });

  describe('empty RBAC but no usable admin → skip, retry on the next start', () => {
    it("variable unset ('') → not_configured", () => {
      expect(
        decideBootstrap(state({ adminUserId: '', adminUserStatus: null })),
      ).toEqual({ run: false, reason: 'not_configured' });
    });

    it('no such user → admin_user_not_found', () => {
      expect(decideBootstrap(state({ adminUserStatus: null }))).toEqual({
        run: false,
        reason: 'admin_user_not_found',
      });
    });

    it.each([
      UserStatus.Pending,
      UserStatus.Blocked,
      UserStatus.Deleting,
      UserStatus.Deleted,
    ])(
      '%s user → admin_user_inactive (an inactive admin would lock RBAC forever)',
      (status) => {
        expect(decideBootstrap(state({ adminUserStatus: status }))).toEqual({
          run: false,
          reason: 'admin_user_inactive',
        });
      },
    );
  });
});

describe('seed catalog (rbac doc 1.1)', () => {
  it('rbac:{manage} and users:{read, read_any, update, update_any, delete, delete_any, list} only', () => {
    expect(SEED_PERMISSIONS).toEqual({
      rbac: ['manage'],
      users: [
        'read',
        'read_any',
        'update',
        'update_any',
        'delete',
        'delete_any',
        'list',
      ],
    });
  });

  it('user → users@read/update/delete explicitly; admin → all_actions on rbac and users', () => {
    expect(SEED_ROLES).toEqual({
      user: { users: ['read', 'update', 'delete'] },
      admin: { rbac: 'all', users: 'all' },
    });
  });

  it('every explicitly granted action exists in the catalog', () => {
    for (const grants of Object.values(SEED_ROLES)) {
      for (const [permission, grant] of Object.entries(grants)) {
        expect(SEED_PERMISSIONS[permission]).toBeDefined();
        if (grant !== 'all') {
          for (const action of grant) {
            expect(SEED_PERMISSIONS[permission]).toContain(action);
          }
        }
      }
    }
  });
});
