import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { UserStatus } from '@/modules/users/entities/user.entity';

import {
  Transformation,
  TransformationStatus,
  TransformationType,
} from './transformation.entity';

/** A union, so "success with an error code" does not compile. The table's CHECK says the same in SQL. */
export type AttemptOutcome =
  | { status: 'success'; outputSize: number }
  | { status: 'error'; errorCode: string };

export interface FinishedAttempt {
  id: string;
  userId: string;
  type: TransformationType;
  sourceFormat: string;
  targetFormat: string;
  inputSize: number;
  startedAt: Date;
  durationMs: number;
  outcome: AttemptOutcome;
}

/** `user_inactive`: nothing was written; the caller must answer 401 and drop the result. */
export type RecordResult = 'recorded' | 'user_inactive';

/**
 * Writes one history row per finished attempt (common doc 1.3.2 steps 7–8).
 *
 * WHY it checks the user again: the guard saw `active` before a conversion that may take 30 s. If the
 * account's deletion was accepted meanwhile, its eraser may already have run, and a row inserted now
 * would outlive the account. `FOR SHARE` orders the two:
 * - deletion's UPDATE of the user row is first → we wait for it, then see `deleting` → no insert;
 * - we are first → deletion waits for our commit, so its eraser finds the row.
 * SHARE, not UPDATE: parallel conversions of one user do not block each other.
 *
 * A database error is thrown: without a history row the result must not be returned (→ 503).
 */
@Injectable()
export class TransformationRecorder {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  record(attempt: FinishedAttempt): Promise<RecordResult> {
    return this.dataSource.transaction(async (manager) => {
      const active = await manager.query<unknown[]>(
        'SELECT 1 FROM users WHERE id = $1 AND status = $2 FOR SHARE',
        [attempt.userId, UserStatus.Active],
      );
      if (active.length === 0) {
        return 'user_inactive';
      }

      const { outcome } = attempt;
      await manager.insert(Transformation, {
        id: attempt.id,
        userId: attempt.userId,
        type: attempt.type,
        sourceFormat: attempt.sourceFormat,
        targetFormat: attempt.targetFormat,
        inputSize: attempt.inputSize,
        status:
          outcome.status === 'success'
            ? TransformationStatus.Success
            : TransformationStatus.Error,
        outputSize: outcome.status === 'success' ? outcome.outputSize : null,
        errorCode: outcome.status === 'error' ? outcome.errorCode : null,
        durationMs: attempt.durationMs,
        createdAt: attempt.startedAt,
        // Derived, not a second clock reading: the three columns can never disagree.
        completedAt: new Date(attempt.startedAt.getTime() + attempt.durationMs),
      });
      return 'recorded';
    });
  }
}
