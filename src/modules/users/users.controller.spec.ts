import { Readable } from 'node:stream';

import { Logger, StreamableFile } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { FastifyReply } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { StorageAdapter } from '@/core/storage/storage.adapter';
import { OwnershipService } from '@/modules/rbac/ownership.service';

import { User, UserStatus } from './entities/user.entity';
import { UserThrottleGuard } from './guards/user-throttle.guard';
import { EmailChangeService } from './email-change.service';
import { UserPhotoService } from './user-photo.service';
import { UserUpdateService } from './user-update.service';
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
        { provide: StorageAdapter, useValue: { read: jest.fn() } },
        // The read routes never touch the write service (PATCH is covered by users-update.e2e-spec.ts).
        { provide: UserUpdateService, useValue: {} },
        // The write routes are covered by the e2e suites (email change, photo upload).
        { provide: EmailChangeService, useValue: {} },
        { provide: UserPhotoService, useValue: {} },
      ],
    })
      // The rate limit is tested on its own (user-throttle.guard.spec.ts); calling the handler
      // directly never runs guards, but Nest still instantiates @UseGuards ones at compile time.
      .overrideGuard(UserThrottleGuard)
      .useValue({ canActivate: () => true })
      .compile();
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

/**
 * `GET /users/{userId}/photo`. Same order as getById up to the lookup, then the 404 rule
 * (`isPhotoVisible`, before storage) and the storage-result mapping (found → stream, else 503).
 */
describe('UsersController.getPhoto', () => {
  let controller: UsersController;
  let calls: string[];
  let headers: Record<string, string>;
  const users = { findPhotoRefById: jest.fn() };
  const ownership = { assertOwnerOrAny: jest.fn() };
  const storage = { read: jest.fn() };
  const reply = {
    header: (name: string, value: string) => {
      headers[name.toLowerCase()] = value;
      return reply;
    },
  } as unknown as FastifyReply;

  const ref = (overrides: Partial<Pick<User, 'status' | 'photoKey'>> = {}) => ({
    id: OTHER,
    status: UserStatus.Active,
    photoKey: `users/${OTHER}/secret-key.webp`,
    ...overrides,
  });

  beforeEach(async () => {
    jest.resetAllMocks();
    calls = [];
    headers = {};
    ownership.assertOwnerOrAny.mockImplementation(() => {
      calls.push('ownership');
      return Promise.resolve();
    });
    users.findPhotoRefById.mockImplementation(() => {
      calls.push('lookup');
      return Promise.resolve(ref());
    });
    storage.read.mockImplementation(() => {
      calls.push('storage');
      return Promise.resolve({
        status: 'found',
        stream: Readable.from([Buffer.from('RIFF....WEBP')]),
        size: 12,
      });
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        { provide: UsersService, useValue: users },
        { provide: OwnershipService, useValue: ownership },
        { provide: ConfigService, useValue: { get: () => 'unused' } },
        { provide: StorageAdapter, useValue: storage },
        { provide: UserUpdateService, useValue: {} },
        // The write routes are covered by the e2e suites (email change, photo upload).
        { provide: EmailChangeService, useValue: {} },
        { provide: UserPhotoService, useValue: {} },
      ],
    })
      // The rate limit is tested on its own (user-throttle.guard.spec.ts); calling the handler
      // directly never runs guards, but Nest still instantiates @UseGuards ones at compile time.
      .overrideGuard(UserThrottleGuard)
      .useValue({ canActivate: () => true })
      .compile();
    controller = moduleRef.get(UsersController);
  });

  const photo = (userId: string) =>
    controller.getPhoto({ userId: ME }, { userId }, reply);

  describe('order and 404s (before storage)', () => {
    it('ownership → lookup → storage, with the op name for the audit line', async () => {
      await photo(OTHER);

      expect(calls).toEqual(['ownership', 'lookup', 'storage']);
      expect(ownership.assertOwnerOrAny).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerUserId: OTHER,
          anyAction: 'read_any',
          op: 'UsersController.getPhoto',
        }),
      );
    });

    it('ownership denied → 403 propagates, no lookup, no storage', async () => {
      ownership.assertOwnerOrAny.mockRejectedValue(
        new ApiException(403, 'permission_denied', 'denied'),
      );

      await expect(failure(photo(OTHER))).resolves.toEqual({
        status: 403,
        code: 'permission_denied',
      });
      expect(calls).toEqual([]);
    });

    it('valid format, not a UUID → 404 without a query', async () => {
      await expect(failure(photo('not_a-uuid'))).resolves.toEqual({
        status: 404,
        code: 'not_found',
      });
      expect(calls).toEqual(['ownership']);
    });

    it.each([
      ['no such user', null],
      ['no photo key', ref({ photoKey: null })],
      ['an empty photo key', ref({ photoKey: '' })],
      ['status deleting', ref({ status: UserStatus.Deleting })],
      ['status deleted', ref({ status: UserStatus.Deleted })],
    ])('%s → 404 not_found WITHOUT calling storage', async (_label, row) => {
      users.findPhotoRefById.mockResolvedValue(row);

      await expect(failure(photo(OTHER))).resolves.toEqual({
        status: 404,
        code: 'not_found',
      });
      expect(storage.read).not.toHaveBeenCalled();
    });

    it.each([UserStatus.Pending, UserStatus.Blocked])(
      'status %s still has a viewable photo → storage is read',
      async (status) => {
        users.findPhotoRefById.mockResolvedValue(ref({ status }));

        await photo(OTHER);

        expect(storage.read).toHaveBeenCalledWith(
          `users/${OTHER}/secret-key.webp`,
        );
      },
    );
  });

  describe('storage result → response', () => {
    it('found → StreamableFile of the stored stream, image/webp + length, nosniff, private cache', async () => {
      const file = await photo(OTHER);

      expect(file).toBeInstanceOf(StreamableFile);
      expect(file.getHeaders()).toMatchObject({
        type: 'image/webp',
        length: 12,
      });
      expect(headers).toEqual({
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=300',
      });
    });

    it.each(['not_found', 'unavailable'] as const)(
      '%s → 503 service_unavailable, and NO cache/content headers on the error',
      async (status) => {
        storage.read.mockResolvedValue({ status });

        await expect(failure(photo(OTHER))).resolves.toEqual({
          status: 503,
          code: 'service_unavailable',
        });
        expect(headers['cache-control']).toBeUndefined();
      },
    );

    it('the 503 body never carries the storage key', async () => {
      storage.read.mockResolvedValue({ status: 'not_found' });

      const error: unknown = await photo(OTHER).catch((e: unknown) => e);

      expect(
        JSON.stringify((error as ApiException).getResponse()),
      ).not.toContain('secret-key');
    });
  });
});

/**
 * Audit lines (viewing doc 1.5, plan "Audit"): foreign successes and every 404 after admission are
 * logged as `users.read …`; own successes are not (they would drown the log in a user's own reads).
 * Denials / 429 / 503 have their own lines elsewhere, so no `users.read` line for them here.
 */
describe('UsersController audit lines', () => {
  let controller: UsersController;
  let logs: string[];
  const users = { findProfileById: jest.fn(), findPhotoRefById: jest.fn() };
  const ownership = { assertOwnerOrAny: jest.fn() };
  const storage = { read: jest.fn() };
  const reply = { header: () => reply } as unknown as FastifyReply;
  const KEY = `users/${OTHER}/secret-key.webp`;

  beforeEach(async () => {
    jest.restoreAllMocks();
    jest.resetAllMocks();
    logs = [];
    ownership.assertOwnerOrAny.mockResolvedValue(undefined);
    users.findProfileById.mockImplementation((id: string) =>
      Promise.resolve(user(id)),
    );
    users.findPhotoRefById.mockImplementation((id: string) =>
      Promise.resolve({ id, status: UserStatus.Active, photoKey: KEY }),
    );
    storage.read.mockImplementation(() =>
      Promise.resolve({
        status: 'found',
        stream: Readable.from([Buffer.from('x')]),
        size: 1,
      }),
    );

    const moduleRef = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        { provide: UsersService, useValue: users },
        { provide: OwnershipService, useValue: ownership },
        {
          provide: ConfigService,
          useValue: { get: () => 'https://api.example.test' },
        },
        { provide: StorageAdapter, useValue: storage },
        { provide: UserUpdateService, useValue: {} },
        // The write routes are covered by the e2e suites (email change, photo upload).
        { provide: EmailChangeService, useValue: {} },
        { provide: UserPhotoService, useValue: {} },
      ],
    })
      .overrideGuard(UserThrottleGuard)
      .useValue({ canActivate: () => true })
      .compile();
    controller = moduleRef.get(UsersController);

    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((m: string) => void logs.push(m));
    }
  });

  const readLines = () => logs.filter((l) => l.startsWith('users.read '));
  const profile = (userId: string) =>
    controller.getById({ userId: ME }, { userId }).catch(() => undefined);
  const photo = (userId: string) =>
    controller
      .getPhoto({ userId: ME }, { userId }, reply)
      .catch(() => undefined);

  describe('what is logged', () => {
    it("someone else's profile, ok → one line with every field", async () => {
      await profile(OTHER);

      expect(readLines()).toEqual([
        expect.stringMatching(
          new RegExp(
            `^users\\.read op=profile scope=foreign actorUserId=${ME} ` +
              `targetUserId=${OTHER} result=ok durationMs=\\d+$`,
          ),
        ),
      ]);
    });

    it("someone else's photo, ok → op=photo scope=foreign result=ok", async () => {
      await photo(OTHER);

      expect(readLines()).toEqual([
        expect.stringMatching(/op=photo scope=foreign .*result=ok/),
      ]);
    });

    it.each([
      ['profile, no such row', () => profile(OTHER), 'profile'],
      ['profile, not a UUID', () => profile('not_a-uuid'), 'profile'],
      ['photo, no key', () => photo(OTHER), 'photo'],
    ])('%s → result=not_found', async (_label, run, op) => {
      users.findProfileById.mockResolvedValue(null);
      users.findPhotoRefById.mockResolvedValue({
        id: OTHER,
        status: UserStatus.Active,
        photoKey: null,
      });

      await run();

      expect(readLines()).toEqual([
        expect.stringMatching(new RegExp(`op=${op} .*result=not_found`)),
      ]);
    });

    it('own id, not found → still logged, as scope=self', async () => {
      users.findProfileById.mockResolvedValue(null);

      await profile(ME);

      expect(readLines()).toEqual([
        expect.stringMatching(/scope=self .*result=not_found/),
      ]);
    });

    it('compares ids AS SENT: the own id in upper case is scope=foreign', async () => {
      await profile(ME.toUpperCase());

      expect(readLines()).toEqual([expect.stringContaining('scope=foreign')]);
    });
  });

  describe('what is NOT logged', () => {
    it.each([
      ['own profile', () => profile(ME)],
      ['own photo', () => photo(ME)],
    ])('%s, ok → no users.read line', async (_label, run) => {
      await run();

      expect(readLines()).toEqual([]);
    });

    it('ownership denied → no users.read line (OwnershipService logs it)', async () => {
      ownership.assertOwnerOrAny.mockRejectedValue(
        new ApiException(403, 'permission_denied', 'denied'),
      );

      await profile(OTHER);
      await photo(OTHER);

      expect(readLines()).toEqual([]);
    });

    it.each(['not_found', 'unavailable'] as const)(
      'storage %s → its own 503 line, no users.read result line',
      async (status) => {
        storage.read.mockResolvedValue({ status });

        await photo(OTHER);

        expect(readLines()).toEqual([]);
        expect(logs).toEqual([
          expect.stringMatching(
            /^(users\.photo_inconsistent|storage\.unavailable) /,
          ),
        ]);
      },
    );

    it('never logs the email, the display name, the photo key or the photo URL', async () => {
      users.findProfileById.mockResolvedValue({
        ...user(OTHER),
        displayName: 'Secret Name',
        photoKey: KEY,
      });

      await profile(OTHER);
      await photo(OTHER);
      storage.read.mockResolvedValue({ status: 'not_found' });
      await photo(OTHER);

      const all = logs.join('\n');
      expect(all).not.toContain('someone@example.com');
      expect(all).not.toContain('Secret Name');
      expect(all).not.toContain('secret-key');
      expect(all).not.toContain('https://');
    });
  });
});
