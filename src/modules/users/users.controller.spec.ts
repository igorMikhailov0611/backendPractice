import { Test } from '@nestjs/testing';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { OwnershipService } from '@/modules/rbac/ownership.service';

import { User, UserStatus } from './entities/user.entity';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

const ME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const user = (id: string): User => ({
  id,
  email: 'someone@example.com',
  passwordHash: '$argon2id$secret',
  displayName: null,
  photoKey: null,
  status: UserStatus.Active,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-02T00:00:00Z'),
});

const failure = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (error: unknown) => error,
  );
  if (!(e instanceof ApiException))
    throw new Error(`not ApiException: ${String(e)}`);
  return { status: e.getStatus(), code: e.code };
};

/**
 * The ORDER is the contract: ownership (403) → UUID? (404 without a query) → lookup (404) → profile.
 * The 400 format check is the pipe's job (see user-id-param.dto.spec.ts + the e2e): calling the
 * handler directly skips pipes, so the handler only ever sees an id that already passed the format.
 */
describe('UsersController.getById', () => {
  let controller: UsersController;
  let calls: string[];
  const users = { findProfileById: jest.fn() };
  const ownership = { assertOwnerOrAny: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    calls = [];
    ownership.assertOwnerOrAny.mockImplementation(() => {
      calls.push('ownership');
      return Promise.resolve();
    });
    users.findProfileById.mockImplementation((id: string) => {
      calls.push('lookup');
      return Promise.resolve(user(id));
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        { provide: UsersService, useValue: users },
        { provide: OwnershipService, useValue: ownership },
        {
          provide: ConfigService,
          useValue: { get: () => 'https://api.example.test' },
        },
      ],
    }).compile();
    controller = moduleRef.get(UsersController);
  });

  const get = (userId: string) =>
    controller.getById({ userId: ME }, { userId });

  it('own id → ownership, then lookup, then the 7-field profile', async () => {
    const profile = await get(ME);

    expect(calls).toEqual(['ownership', 'lookup']);
    expect(Object.keys(profile)).toHaveLength(7);
    expect(JSON.stringify(profile)).not.toContain('argon2');
  });

  it('passes the right pair and the target AS SENT (no lowercasing) to the ownership check', async () => {
    await get(OTHER.toUpperCase());

    expect(ownership.assertOwnerOrAny).toHaveBeenCalledWith({
      actorUserId: ME,
      ownerUserId: OTHER.toUpperCase(),
      permission: 'users',
      anyAction: 'read_any',
      op: 'UsersController.getById',
    });
  });

  it('ownership denied → 403 propagates, no lookup', async () => {
    ownership.assertOwnerOrAny.mockRejectedValue(
      new ApiException(403, 'permission_denied', 'denied'),
    );

    await expect(failure(get('not_a-uuid'))).resolves.toEqual({
      status: 403,
      code: 'permission_denied',
    });
    expect(users.findProfileById).not.toHaveBeenCalled();
  });

  it('allowed, valid format but not a UUID → 404 not_found WITHOUT a query', async () => {
    await expect(failure(get('not_a-uuid'))).resolves.toEqual({
      status: 404,
      code: 'not_found',
    });
    expect(calls).toEqual(['ownership']);
  });

  it('allowed, a UUID, but no such user → 404 not_found', async () => {
    users.findProfileById.mockResolvedValue(null);

    await expect(failure(get(OTHER))).resolves.toEqual({
      status: 404,
      code: 'not_found',
    });
  });

  it('builds photoUrl from PUBLIC_API_BASE_URL when the row has a photo key', async () => {
    users.findProfileById.mockResolvedValue({
      ...user(OTHER),
      photoKey: 'users/x/photo.webp',
    });

    const profile = await get(OTHER);

    expect(profile.photoUrl).toBe(
      `https://api.example.test/users/${OTHER}/photo`,
    );
    expect(JSON.stringify(profile)).not.toContain('photo.webp');
  });
});
