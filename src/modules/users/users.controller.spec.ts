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

/** The ORDER is the contract: ownership (403) → id format (400) → lookup (404) → profile. */
describe('UsersController.getById', () => {
  let controller: UsersController;
  let calls: string[];
  const users = { findById: jest.fn() };
  const ownership = { assertOwnerOrAny: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    calls = [];
    ownership.assertOwnerOrAny.mockImplementation(() => {
      calls.push('ownership');
      return Promise.resolve();
    });
    users.findById.mockImplementation((id: string) => {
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

  const get = (id: string) => controller.getById({ userId: ME }, id);

  it('own id → ownership, then lookup, then the 7-field profile', async () => {
    const profile = await get(ME);

    expect(calls).toEqual(['ownership', 'lookup']);
    expect(Object.keys(profile)).toHaveLength(7);
    expect(JSON.stringify(profile)).not.toContain('argon2');
  });

  it('passes the right pair and a lowercased target to the ownership check', async () => {
    await get(OTHER.toUpperCase());

    expect(ownership.assertOwnerOrAny).toHaveBeenCalledWith({
      actorUserId: ME,
      ownerUserId: OTHER,
      permission: 'users',
      anyAction: 'read_any',
      op: 'UsersController.getById',
    });
    expect(users.findById).toHaveBeenCalledWith(OTHER);
  });

  it('ownership denied → 403 propagates, no validation, no lookup', async () => {
    ownership.assertOwnerOrAny.mockRejectedValue(
      new ApiException(403, 'ownership_denied', 'denied'),
    );

    await expect(failure(get('not-a-uuid'))).resolves.toEqual({
      status: 403,
      code: 'ownership_denied',
    });
    expect(users.findById).not.toHaveBeenCalled();
  });

  it('allowed but not a UUID → 400 bad_request, no lookup', async () => {
    await expect(failure(get('not-a-uuid'))).resolves.toEqual({
      status: 400,
      code: 'bad_request',
    });
    expect(calls).toEqual(['ownership']);
  });

  it('allowed, valid, but no such user → 404 not_found', async () => {
    users.findById.mockResolvedValue(null);

    await expect(failure(get(OTHER))).resolves.toEqual({
      status: 404,
      code: 'not_found',
    });
  });
});
