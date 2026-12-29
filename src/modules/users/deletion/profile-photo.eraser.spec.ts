import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { StorageAdapter } from '@/core/storage/storage.adapter';

import { User } from '../entities/user.entity';
import { ProfilePhotoEraser } from './profile-photo.eraser';
import type { UserDataEraser } from './user-data-eraser';

const USER_ID = '6f1c2d3e-0000-4000-8000-000000000042';
const JOB_ID = 'a'.repeat(32);
const KEY = 'photos/6f1c2d3e/abc.webp';

describe('ProfilePhotoEraser', () => {
  let eraser: UserDataEraser; // the contract, as the worker calls it
  const users = { findOne: jest.fn(), update: jest.fn() };
  const storage = { delete: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        ProfilePhotoEraser,
        { provide: getRepositoryToken(User), useValue: users },
        { provide: StorageAdapter, useValue: storage },
      ],
    }).compile();
    eraser = moduleRef.get(ProfilePhotoEraser);
  });

  it('is registered under the name readiness requires', () => {
    expect(eraser.name).toBe('profile_photo');
  });

  it('no photo (or the row is gone) → succeeded without calling storage', async () => {
    users.findOne.mockResolvedValue({ id: USER_ID, photoKey: null });
    expect(await eraser.erase(USER_ID, JOB_ID)).toEqual({
      result: 'succeeded',
      code: 'no_photo',
    });
    users.findOne.mockResolvedValue(null);
    expect((await eraser.erase(USER_ID, JOB_ID)).result).toBe('succeeded');
    expect(storage.delete).not.toHaveBeenCalled();
    expect(users.update).not.toHaveBeenCalled();
  });

  it.each(['deleted', 'not_found'] as const)(
    'storage answers %s → succeeded, and photo_key is cleared only if it still holds that key',
    async (status) => {
      users.findOne.mockResolvedValue({ id: USER_ID, photoKey: KEY });
      storage.delete.mockResolvedValue({ status });

      expect(await eraser.erase(USER_ID, JOB_ID)).toEqual({
        result: 'succeeded',
        code: `photo_${status}`,
      });
      expect(storage.delete).toHaveBeenCalledWith(KEY);
      expect(users.update).toHaveBeenCalledWith(
        { id: USER_ID, photoKey: KEY },
        { photoKey: null },
      );
    },
  );

  it('storage unavailable → retryable_failure, the key stays for the next run', async () => {
    users.findOne.mockResolvedValue({ id: USER_ID, photoKey: KEY });
    storage.delete.mockResolvedValue({ status: 'unavailable' });

    expect(await eraser.erase(USER_ID, JOB_ID)).toEqual({
      result: 'retryable_failure',
      code: 'storage_unavailable',
    });
    expect(users.update).not.toHaveBeenCalled();
  });

  it('never selects anything but id and photo_key', async () => {
    users.findOne.mockResolvedValue(null);
    await eraser.erase(USER_ID, JOB_ID);
    expect(users.findOne).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: { id: true, photoKey: true },
    });
  });
});
