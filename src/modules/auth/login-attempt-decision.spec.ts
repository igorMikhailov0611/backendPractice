import { UserStatus } from '@/modules/users/entities/user.entity';

import { decideNewAttempt } from './login-attempt-decision';

describe('decideNewAttempt', () => {
  const now = new Date('2026-12-02T12:00:00.000Z');
  const sentAgo = (ms: number) => ({
    lastSentAt: new Date(now.getTime() - ms),
  });

  it('first login (no live attempt) → create', () => {
    expect(
      decideNewAttempt({ userStatus: UserStatus.Active, live: null, now }),
    ).toEqual({ kind: 'create' });
  });

  it.each([
    null,
    UserStatus.Pending,
    UserStatus.Blocked,
    UserStatus.Deleting,
    UserStatus.Deleted,
  ])('user %s → user_inactive, even inside the cooldown', (userStatus) => {
    expect(decideNewAttempt({ userStatus, live: sentAgo(1_000), now })).toEqual(
      { kind: 'user_inactive' },
    );
  });

  it('live attempt sent 1 s ago → cooldown, 59 s left', () => {
    expect(
      decideNewAttempt({
        userStatus: UserStatus.Active,
        live: sentAgo(1_000),
        now,
      }),
    ).toEqual({ kind: 'cooldown', retryAfterSeconds: 59 });
  });

  it('partial seconds round UP, so a client that waits exactly that long is never refused', () => {
    expect(
      decideNewAttempt({
        userStatus: UserStatus.Active,
        live: sentAgo(59_001),
        now,
      }),
    ).toEqual({ kind: 'cooldown', retryAfterSeconds: 1 });
  });

  it('sent exactly 60 s ago → create (the boundary is allowed)', () => {
    expect(
      decideNewAttempt({
        userStatus: UserStatus.Active,
        live: sentAgo(60_000),
        now,
      }),
    ).toEqual({ kind: 'create' });
  });

  it('sent long ago (even expired) → create', () => {
    expect(
      decideNewAttempt({
        userStatus: UserStatus.Active,
        live: sentAgo(3_600_000),
        now,
      }),
    ).toEqual({ kind: 'create' });
  });
});
