import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';

import { StorageAdapter } from '@/core/storage/storage.adapter';
import type {
  EraseResult,
  UserDataEraser,
} from '@/modules/users/deletion/user-data-eraser';

import { Transformation } from './transformation.entity';

/** Files deleted at the same time. A user may have thousands; storage should not get them all at once. */
export const ERASE_BATCH_SIZE = 20;

/**
 * The transformations module's part of an account deletion (common doc "User deletion", 1.3.4): the
 * user's saved files, then every history row.
 *
 * FILE BEFORE ROW: only the row knows where the file is. The other order, and a crash in between, would
 * leave a private file that nobody can find. This way round, the next run gets `not_found` for a file
 * that is already gone, which counts as deleted.
 *
 * Rows go batch by batch, so a run that fails halfway keeps its progress. No row can appear meanwhile:
 * the user is already `deleting`, and TransformationRecorder inserts only for an `active` user.
 *
 * No transaction is open during the storage calls: slow network must not hold database locks.
 *
 * A database error is thrown, not returned: the worker's `safeErase` turns it into a retry
 * (`eraser_error`). Logs nothing, not even a count (deletion doc 1.5).
 */
@Injectable()
export class TransformationsEraser implements UserDataEraser {
  readonly name = 'transformations';

  constructor(
    @InjectRepository(Transformation)
    private readonly transformations: Repository<Transformation>,
    private readonly storage: StorageAdapter,
  ) {}

  async erase(userId: string): Promise<EraseResult> {
    for (;;) {
      const saved = await this.transformations.find({
        where: { userId, storedFileKey: Not(IsNull()) },
        select: { id: true, storedFileKey: true },
        take: ERASE_BATCH_SIZE,
      });
      if (saved.length === 0) break;

      const results = await Promise.all(
        saved.map(({ storedFileKey }) => this.storage.delete(storedFileKey!)),
      );
      const gone = saved.filter((_, i) => results[i].status !== 'unavailable');
      if (gone.length > 0) {
        await this.transformations.delete({ id: In(gone.map(({ id }) => id)) });
      }
      if (gone.length < saved.length) {
        return { result: 'retryable_failure', code: 'storage_unavailable' };
      }
    }

    // Only rows without a file: a row with a key must never go before its file.
    await this.transformations.delete({ userId, storedFileKey: IsNull() });
    return { result: 'succeeded', code: 'transformations_deleted' };
  }
}
