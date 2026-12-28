import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import type {
  EraseResult,
  UserDataEraser,
} from '@/modules/users/deletion/user-data-eraser';

import { Transformation } from './transformation.entity';

/**
 * The transformations module's part of an account deletion (common doc "User deletion", 1.3.4): every
 * history row of the user, in one DELETE.
 *
 * Idempotent: a repeat finds nothing and still succeeds. No row can appear after it ran, because the
 * user is already `deleting` and TransformationRecorder inserts only for an `active` user, under a lock.
 *
 * Only rows for now: `save=true` is refused, so no stored files exist. The storage step must delete the
 * files HERE, BEFORE the rows (doc 1.3.4): the rows are what leads to the files, so deleting them first
 * and then crashing would leave files nobody can find.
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
  ) {}

  async erase(userId: string): Promise<EraseResult> {
    await this.transformations.delete({ userId });
    return { result: 'succeeded', code: 'transformations_deleted' };
  }
}
