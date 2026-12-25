import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { StorageAdapter } from '@/core/storage/storage.adapter';

import { User } from '../entities/user.entity';
import type { EraseResult, UserDataEraser } from './user-data-eraser';

/**
 * The users module's eraser (deletion doc 1.3.5 "the mandatory eraser"): the profile photo object.
 *
 * 1. read `photo_key`: none → `succeeded` (nothing to erase, or a previous run already finished);
 * 2. `storage.delete(key)`: `deleted` and `not_found` both mean "gone" → go on; `unavailable` → retry;
 * 3. `photo_key = NULL`, only if it still holds THAT key (compare-and-set, no lock needed).
 *
 * Step 3 is what lets the final transaction "check again that the photo is deleted or absent"
 * (1.3.6 step 2) without calling storage inside a DB transaction: it just checks `photo_key IS NULL`.
 * A crash between 2 and 3 is harmless: the next run finds the key, `delete` answers `not_found`, and
 * step 3 runs then. No new photo can appear meanwhile: photo writes refuse a `deleting` user (409).
 *
 * Runs with NO transaction open: network I/O never holds a row lock.
 */
@Injectable()
export class ProfilePhotoEraser implements UserDataEraser {
  readonly name = 'profile_photo';

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly storage: StorageAdapter,
  ) {}

  async erase(userId: string): Promise<EraseResult> {
    const row = await this.users.findOne({
      where: { id: userId },
      select: { id: true, photoKey: true },
    });
    if (!row?.photoKey) {
      return { result: 'succeeded', code: 'no_photo' };
    }

    const deleted = await this.storage.delete(row.photoKey);
    if (deleted.status === 'unavailable') {
      return { result: 'retryable_failure', code: 'storage_unavailable' };
    }

    // `update()` would also bump `updated_at`; the final anonymization sets that anyway.
    await this.users.update(
      { id: userId, photoKey: row.photoKey },
      { photoKey: null },
    );
    return { result: 'succeeded', code: `photo_${deleted.status}` };
  }
}
