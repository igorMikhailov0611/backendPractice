import { User, UserStatus } from '../entities/user.entity';
import { toSafeProfile } from './safe-profile.dto';

describe('toSafeProfile', () => {
  const user: User = {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'user@example.com',
    passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$secret',
    status: UserStatus.Active,
    createdAt: new Date('2026-12-01T10:00:00Z'),
    updatedAt: new Date('2026-12-02T11:30:00Z'),
  };

  it('returns exactly the 7 contract fields, dates as ISO strings', () => {
    expect(toSafeProfile(user)).toEqual({
      id: user.id,
      email: 'user@example.com',
      displayName: null,
      photoUrl: null,
      status: 'active',
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
  });

  it('never carries the password hash, even with extra properties on the entity', () => {
    const withExtras = Object.assign({}, user, { photoKey: 's3://secret' });

    const json = JSON.stringify(toSafeProfile(withExtras));

    expect(json).not.toContain('argon2');
    expect(json).not.toContain('passwordHash');
    expect(json).not.toContain('photoKey');
  });
});
