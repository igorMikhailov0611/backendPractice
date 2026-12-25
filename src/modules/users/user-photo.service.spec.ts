import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ApiException } from '@/core/http/api-exception';
import { StorageAdapter } from '@/core/storage/storage.adapter';

import {
  StorageCleanupJob,
  StorageCleanupReason,
} from './entities/storage-cleanup-job.entity';
import { User, UserStatus } from './entities/user.entity';
import { newPhotoKey, UserPhotoService } from './user-photo.service';

// No-op @Transactional(): the atomic swap against real Postgres is proven in users-photo-update.e2e-spec.ts.
jest.mock('typeorm-transactional', () => ({
  ...jest.requireActual<object>('typeorm-transactional'),
  Transactional: () => () => undefined,
}));

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OLD_KEY = 'photos/old.webp';
const WEBP = Buffer.from('webp');

describe('newPhotoKey', () => {
  it('photos/<64 hex>.webp, different every time (256 random bits)', () => {
    const a = newPhotoKey();

    expect(a).toMatch(/^photos\/[0-9a-f]{64}\.webp$/);
    expect(newPhotoKey()).not.toBe(a);
  });
});

describe('UserPhotoService', () => {
  let service: UserPhotoService;
  let row: { id: string; status: UserStatus; photoKey: string | null } | null;
  const users = {
    findOne: jest.fn(() => Promise.resolve(row ? { ...row } : null)),
    update: jest.fn((_where: unknown, patch: { photoKey: string | null }) => {
      if (row) row.photoKey = patch.photoKey;
      return Promise.resolve({ affected: 1 });
    }),
  };
  /** The values the last enqueue inserted. */
  let enqueued: { objectKey: string; reason: StorageCleanupReason }[];
  const builder = {
    insert: () => builder,
    values: (v: { objectKey: string; reason: StorageCleanupReason }) => {
      enqueued.push(v);
      return builder;
    },
    orIgnore: () => builder,
    returning: () => builder,
    execute: () => Promise.resolve({ raw: [{ id: 'job-1' }] }),
  };
  const jobs = { createQueryBuilder: () => builder };
  const storage = {
    write: jest.fn(),
    delete: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    row = { id: USER_ID, status: UserStatus.Active, photoKey: null };
    enqueued = [];
    storage.write.mockResolvedValue({ status: 'written' });
    storage.delete.mockResolvedValue({ status: 'deleted' });

    const moduleRef = await Test.createTestingModule({
      providers: [
        UserPhotoService,
        { provide: getRepositoryToken(User), useValue: users },
        { provide: getRepositoryToken(StorageCleanupJob), useValue: jobs },
        { provide: StorageAdapter, useValue: storage },
      ],
    }).compile();
    service = moduleRef.get(UserPhotoService);
  });
  afterEach(() => jest.restoreAllMocks());

  const statusOf = (promise: Promise<unknown>) =>
    promise.then(
      () => 'resolved',
      (e: unknown) => (e instanceof ApiException ? e.getStatus() : e),
    );

  describe('replace', () => {
    it('first photo: write the object, then point the profile at it; no cleanup job', async () => {
      const result = await service.replace(USER_ID, WEBP);

      const [key, bytes, type] = storage.write.mock.calls[0] as [
        string,
        Buffer,
        string,
      ];
      expect(key).toMatch(/^photos\/[0-9a-f]{64}\.webp$/);
      expect([bytes, type]).toEqual([WEBP, 'image/webp']);
      expect(users.update).toHaveBeenCalledWith(
        { id: USER_ID },
        { photoKey: key },
      );
      expect(result.replaced).toBe(false);
      expect(enqueued).toEqual([]);
    });

    it('replacing: the OLD key is queued as photo_replaced', async () => {
      row!.photoKey = OLD_KEY;

      const result = await service.replace(USER_ID, WEBP);

      expect(result.replaced).toBe(true);
      expect(enqueued).toEqual([
        { objectKey: OLD_KEY, reason: StorageCleanupReason.PhotoReplaced },
      ]);
    });

    it('missing target → 404 before any storage write', async () => {
      row = null;

      expect(await statusOf(service.replace(USER_ID, WEBP))).toBe(404);
      expect(storage.write).not.toHaveBeenCalled();
    });

    it.each([UserStatus.Pending, UserStatus.Deleting, UserStatus.Deleted])(
      '%s target → 409 before any storage write',
      async (status) => {
        row!.status = status;

        expect(await statusOf(service.replace(USER_ID, WEBP))).toBe(409);
        expect(storage.write).not.toHaveBeenCalled();
      },
    );

    it('storage write fails → 503, the profile untouched', async () => {
      storage.write.mockResolvedValue({ status: 'unavailable' });

      expect(await statusOf(service.replace(USER_ID, WEBP))).toBe(503);
      expect(users.update).not.toHaveBeenCalled();
    });

    it('the status changed between the pre-check and the lock → 409, and the new object is deleted again', async () => {
      users.findOne
        .mockResolvedValueOnce({
          id: USER_ID,
          status: UserStatus.Active,
          photoKey: null,
        })
        .mockResolvedValueOnce({
          id: USER_ID,
          status: UserStatus.Deleting,
          photoKey: null,
        });

      expect(await statusOf(service.replace(USER_ID, WEBP))).toBe(409);
      const written = (storage.write.mock.calls[0] as [string])[0];
      expect(storage.delete).toHaveBeenCalledWith(written);
      expect(users.update).not.toHaveBeenCalled();
    });
  });

  describe('clear', () => {
    it('with a photo → photo_key null + a photo_cleared job; storage is NOT called', async () => {
      row!.photoKey = OLD_KEY;

      expect(await service.clear(USER_ID)).toBe(true);
      expect(users.update).toHaveBeenCalledWith(
        { id: USER_ID },
        { photoKey: null },
      );
      expect(enqueued).toEqual([
        { objectKey: OLD_KEY, reason: StorageCleanupReason.PhotoCleared },
      ]);
      expect(storage.delete).not.toHaveBeenCalled();
    });

    it('without a photo → false, nothing written', async () => {
      expect(await service.clear(USER_ID)).toBe(false);
      expect(users.update).not.toHaveBeenCalled();
    });

    it('missing → 404; deleting → 409', async () => {
      row = null;
      expect(await statusOf(service.clear(USER_ID))).toBe(404);
      row = { id: USER_ID, status: UserStatus.Deleting, photoKey: OLD_KEY };
      expect(await statusOf(service.clear(USER_ID))).toBe(409);
    });
  });
});
