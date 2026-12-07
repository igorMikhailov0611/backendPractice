import {
  buildSnapshot,
  isAllowed,
  PolicyIntegrityError,
  PolicyRows,
} from './policy-snapshot';

/**
 * A small policy shaped like the bootstrap one (plan B "Bootstrap"):
 * - `users` {read, read_any, update}, `rbac` {manage}, `reports` {export} (nobody holds it);
 * - role `user`   → users: explicit {read, update};
 * - role `admin`  → rbac: all_actions;
 * - role `auditor`→ users: explicit {read_any};
 * - alice: user; bob: user + auditor; carol: admin; dave: no roles.
 */
const rows = (): PolicyRows => ({
  version: 7,
  permissions: [
    { id: 'p-users', name: 'users' },
    { id: 'p-rbac', name: 'rbac' },
    { id: 'p-reports', name: 'reports' },
  ],
  permissionActions: [
    { id: 'a-read', permissionId: 'p-users', name: 'read' },
    { id: 'a-read-any', permissionId: 'p-users', name: 'read_any' },
    { id: 'a-update', permissionId: 'p-users', name: 'update' },
    { id: 'a-manage', permissionId: 'p-rbac', name: 'manage' },
    { id: 'a-export', permissionId: 'p-reports', name: 'export' },
  ],
  grants: [
    {
      id: 'g-user',
      roleId: 'r-user',
      permissionId: 'p-users',
      allActions: false,
    },
    {
      id: 'g-admin',
      roleId: 'r-admin',
      permissionId: 'p-rbac',
      allActions: true,
    },
    {
      id: 'g-auditor',
      roleId: 'r-auditor',
      permissionId: 'p-users',
      allActions: false,
    },
  ],
  grantActions: [
    { grantId: 'g-user', permissionActionId: 'a-read' },
    { grantId: 'g-user', permissionActionId: 'a-update' },
    { grantId: 'g-auditor', permissionActionId: 'a-read-any' },
  ],
  userRoles: [
    { userId: 'alice', roleId: 'r-user' },
    { userId: 'bob', roleId: 'r-user' },
    { userId: 'bob', roleId: 'r-auditor' },
    { userId: 'carol', roleId: 'r-admin' },
  ],
});

describe('isAllowed', () => {
  const snapshot = buildSnapshot(rows());

  it('explicit action listed in the grant → allowed', () => {
    expect(isAllowed(snapshot, 'alice', 'users', 'read')).toBe(true);
    expect(isAllowed(snapshot, 'alice', 'users', 'update')).toBe(true);
  });

  it('explicit grant, action not listed → denied', () => {
    expect(isAllowed(snapshot, 'alice', 'users', 'read_any')).toBe(false);
  });

  it('roles combine as a union: one role is enough', () => {
    expect(isAllowed(snapshot, 'bob', 'users', 'read')).toBe(true); // from `user`
    expect(isAllowed(snapshot, 'bob', 'users', 'read_any')).toBe(true); // from `auditor`
  });

  it('all_actions covers an action the permission has', () => {
    expect(isAllowed(snapshot, 'carol', 'rbac', 'manage')).toBe(true);
  });

  it('all_actions does NOT cover an action the permission does not have', () => {
    expect(isAllowed(snapshot, 'carol', 'rbac', 'delete_everything')).toBe(
      false,
    );
  });

  it('all_actions on one permission says nothing about another', () => {
    expect(isAllowed(snapshot, 'carol', 'users', 'read')).toBe(false);
  });

  it('unknown permission → denied', () => {
    expect(isAllowed(snapshot, 'alice', 'billing', 'read')).toBe(false);
  });

  it('a permission nobody holds → denied', () => {
    expect(isAllowed(snapshot, 'carol', 'reports', 'export')).toBe(false);
  });

  it('a user with no roles → denied', () => {
    expect(isAllowed(snapshot, 'dave', 'users', 'read')).toBe(false);
  });

  it('an unknown user → denied', () => {
    expect(isAllowed(snapshot, 'mallory', 'users', 'read')).toBe(false);
  });

  it('a role id with no grants at all → denied', () => {
    const s = buildSnapshot({
      ...rows(),
      userRoles: [{ userId: 'erin', roleId: 'r-empty' }],
    });
    expect(isAllowed(s, 'erin', 'users', 'read')).toBe(false);
  });

  it('all_actions picks up an action added later (current AND future, RBAC 1.3.4)', () => {
    const base = rows();
    const s = buildSnapshot({
      ...base,
      permissionActions: [
        ...base.permissionActions,
        { id: 'a-audit', permissionId: 'p-rbac', name: 'audit' },
      ],
    });
    expect(isAllowed(s, 'carol', 'rbac', 'audit')).toBe(true);
  });
});

describe('buildSnapshot', () => {
  it('keeps the version and joins ids into names', () => {
    const s = buildSnapshot(rows());

    expect(s.version).toBe(7);
    expect([...s.permissionActions.get('users')!]).toEqual([
      'read',
      'read_any',
      'update',
    ]);
    expect(s.roleGrants.get('r-user')!.get('users')).toEqual({
      allActions: false,
      actions: new Set(['read', 'update']),
    });
    expect(s.userRoles.get('bob')).toEqual(['r-user', 'r-auditor']);
  });

  it('an all_actions grant ignores leftover explicit rows', () => {
    const base = rows();
    const s = buildSnapshot({
      ...base,
      grantActions: [
        ...base.grantActions,
        { grantId: 'g-admin', permissionActionId: 'a-manage' },
      ],
    });
    expect(s.roleGrants.get('r-admin')!.get('rbac')!.actions.size).toBe(0);
  });

  it('a permission with no actions is still known (empty set)', () => {
    const s = buildSnapshot({
      ...rows(),
      permissions: [...rows().permissions, { id: 'p-empty', name: 'empty' }],
    });
    expect(s.permissionActions.get('empty')!.size).toBe(0);
  });

  describe('integrity check → PolicyIntegrityError (the snapshot is never built)', () => {
    it('a grant action that belongs to another permission', () => {
      const base = rows();
      expect(() =>
        buildSnapshot({
          ...base,
          // g-user is on `users`, a-manage is an action of `rbac`
          grantActions: [{ grantId: 'g-user', permissionActionId: 'a-manage' }],
        }),
      ).toThrow(PolicyIntegrityError);
    });

    it('a grant action pointing to a missing grant or action', () => {
      expect(() =>
        buildSnapshot({
          ...rows(),
          grantActions: [{ grantId: 'g-ghost', permissionActionId: 'a-read' }],
        }),
      ).toThrow(PolicyIntegrityError);
      expect(() =>
        buildSnapshot({
          ...rows(),
          grantActions: [{ grantId: 'g-user', permissionActionId: 'a-ghost' }],
        }),
      ).toThrow(PolicyIntegrityError);
    });

    it('a grant on a missing permission', () => {
      const base = rows();
      expect(() =>
        buildSnapshot({
          ...base,
          grants: [
            ...base.grants,
            {
              id: 'g-x',
              roleId: 'r-user',
              permissionId: 'p-ghost',
              allActions: true,
            },
          ],
        }),
      ).toThrow(PolicyIntegrityError);
    });

    it('an action of a missing permission', () => {
      const base = rows();
      expect(() =>
        buildSnapshot({
          ...base,
          permissionActions: [
            ...base.permissionActions,
            { id: 'a-x', permissionId: 'p-ghost', name: 'x' },
          ],
        }),
      ).toThrow(PolicyIntegrityError);
    });

    it.each([NaN, -1, 2 ** 53])('an invalid version (%p)', (version) => {
      expect(() => buildSnapshot({ ...rows(), version })).toThrow(
        PolicyIntegrityError,
      );
    });
  });
});
