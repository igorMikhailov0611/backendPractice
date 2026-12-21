import { User, UserStatus } from '../entities/user.entity';
import {
  isPhotoVisible,
  SafeProfileSource,
  toSafeProfile,
} from './safe-profile.dto';

const BASE = 'https://api.example.test';

const row = (
  overrides: Partial<SafeProfileSource> = {},
): SafeProfileSource => ({
  id: '11111111-1111-4111-8111-111111111111',
  email: 'user@example.com',
  displayName: null,
  photoKey: null,
  status: UserStatus.Active,
  createdAt: new Date('2026-12-01T10:00:00Z'),
  updatedAt: new Date('2026-12-02T11:30:00Z'),
  ...overrides,
});

describe('isPhotoVisible (viewing doc 1.3.2: one rule for photoUrl and the photo endpoint)', () => {
  it('is false without a key, whatever the status', () => {
    for (const status of Object.values(UserStatus)) {
      expect(isPhotoVisible({ status, photoKey: null })).toBe(false);
    }
  });

  it.each([UserStatus.Pending, UserStatus.Active, UserStatus.Blocked])(
    'is true for %s with a key (every live status stays viewable)',
    (status) => {
      expect(isPhotoVisible({ status, photoKey: 'k/1.webp' })).toBe(true);
    },
  );

  it.each([UserStatus.Deleting, UserStatus.Deleted])(
    'is false for %s even with a key (the worker may have removed the object)',
    (status) => {
      expect(isPhotoVisible({ status, photoKey: 'k/1.webp' })).toBe(false);
    },
  );

  it('is false for an unknown future status (fail closed)', () => {
    expect(
      isPhotoVisible({
        status: 'archived' as UserStatus,
        photoKey: 'k/1.webp',
      }),
    ).toBe(false);
  });
});

describe('toSafeProfile', () => {
  it('returns exactly the 7 contract fields, dates as ISO strings', () => {
    const profile = toSafeProfile(row({ displayName: 'Ёжик' }), BASE);

    expect(profile).toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      email: 'user@example.com',
      displayName: 'Ёжик',
      photoUrl: null,
      status: 'active',
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(Object.keys(profile)).toHaveLength(7);
  });

  it('builds an absolute photoUrl from the base URL and the id, never from the key', () => {
    const profile = toSafeProfile(
      row({ photoKey: 'users/secret-key.webp' }),
      BASE,
    );

    expect(profile.photoUrl).toBe(
      'https://api.example.test/users/11111111-1111-4111-8111-111111111111/photo',
    );
  });

  it('keeps a base-URL path prefix', () => {
    const profile = toSafeProfile(
      row({ photoKey: 'k' }),
      'https://example.test/api',
    );

    expect(profile.photoUrl).toBe(
      'https://example.test/api/users/11111111-1111-4111-8111-111111111111/photo',
    );
  });

  it.each([UserStatus.Deleting, UserStatus.Deleted])(
    'photoUrl is null for %s even when the key is still set',
    (status) => {
      expect(
        toSafeProfile(row({ status, photoKey: 'k' }), BASE).photoUrl,
      ).toBeNull();
    },
  );

  it('never carries the password hash or the photo key, even when the row has them', () => {
    const fullEntity: User = {
      ...row({ photoKey: 'users/secret-key.webp' }),
      passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$secret',
    };

    const json = JSON.stringify(toSafeProfile(fullEntity, BASE));

    expect(json).not.toContain('argon2');
    expect(json).not.toContain('passwordHash');
    expect(json).not.toContain('photoKey');
    expect(json).not.toContain('secret-key');
  });
});
