import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { isUniqueViolation } from '@/core/database/postgres-errors';
import { ApiException } from '@/core/http/api-exception';
import {
  LoginChallenge,
  LoginChallengeConsumedReason,
} from '@/modules/auth/entities/login-challenge.entity';
import { PolicyWriter } from '@/modules/rbac/policy-writer.service';

import type { PatchableStatus, UpdatableField } from './dto/update-user.dto';
import {
  EmailChangeChallenge,
  EmailChangeConsumedReason,
} from './entities/email-change-challenge.entity';
import { User, UserStatus } from './entities/user.entity';
import type { ProfileRow } from './users.service';

/** Already validated + normalized values, only the fields the client sent. */
export interface ProfileChanges {
  displayName?: string | null;
  email?: string;
  status?: PatchableStatus;
}

export interface ProfileUpdateResult {
  row: ProfileRow;
  /** false = every sent value already matched: nothing written, `updatedAt` unchanged (doc 1.3.1 step 13). */
  changed: boolean;
  /** Set only when the status really changed: the controller logs `users.status_changed`. */
  statusChange?: { from: UserStatus; to: PatchableStatus };
}

/**
 * Update doc 1.3.1 step 7: PATCH only edits `active` and `blocked`. `pending` ends through registration;
 * `deleting` / `deleted` belong to the deletion process.
 */
const EDITABLE_STATUSES: ReadonlySet<UserStatus> = new Set([
  UserStatus.Active,
  UserStatus.Blocked,
]);

/**
 * Same columns as `UsersService.findProfileById`: the projector's inputs, never `password_hash`.
 * Exported for the other users-module writes (email-change confirm, photo upload).
 */
export const PROFILE_SELECT = {
  id: true,
  email: true,
  displayName: true,
  photoKey: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * The write side of `PATCH /users/{userId}` (update plan "Endpoints"). Called by the controller only
 * AFTER the permission and ownership checks, with a UUID `targetUserId`.
 *
 * LOCK ORDER, the same in every users-module write (plan "Shared infrastructure"):
 *   `rbac_policy_state` (PolicyWriter.lock) → `users` row → challenges → jobs.
 * Two transactions that take the same locks in the same order can wait for each other but never
 * deadlock. Deletion (A-later) takes the policy lock first too, so "block the last admin" and
 * "delete the other admin" are serialized instead of both passing the invariant.
 */
@Injectable()
export class UserUpdateService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(EmailChangeChallenge)
    private readonly emailChallenges: Repository<EmailChangeChallenge>,
    @InjectRepository(LoginChallenge)
    private readonly loginChallenges: Repository<LoginChallenge>,
    private readonly policy: PolicyWriter,
  ) {}

  /**
   * Doc 1.3.1 steps 6–13, in one transaction; any throw rolls ALL of it back:
   *   [blocked requested → policy lock] → lock user (404) → editable status (409)
   *   → diff (all equal → 200 unchanged) → one UPDATE (23505 → 409)
   *   → email changed: consume the live email challenge as `admin_override`
   *   → active → blocked: consume login + email challenges as `user_inactive`, then the admin invariant (409).
   *
   * No savepoint here (the plan's "nested transaction"): every failure after the UPDATE answers 409
   * WITH NO CHANGES (doc steps 9–10), so rolling back the whole transaction is exactly right. A savepoint
   * matters only when the transaction must COMMIT something after the failed statement: that is
   * email-change confirm (A7), which records `email_conflict` and commits.
   */
  @Transactional()
  async updateProfile(
    targetUserId: string,
    changes: ProfileChanges,
  ): Promise<ProfileUpdateResult> {
    // Before the user row (lock order). Taken whenever blocking is REQUESTED, even if the target turns
    // out to be blocked already: we only know after locking the user, and taking it then is too late.
    if (changes.status === UserStatus.Blocked) {
      await this.policy.lock();
    }

    const row = await this.users.findOne({
      where: { id: targetUserId },
      select: PROFILE_SELECT,
      lock: { mode: 'pessimistic_write' },
    });
    if (!row) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'not_found',
        'User not found',
      );
    }
    if (!EDITABLE_STATUSES.has(row.status)) {
      throw new ApiException(
        HttpStatus.CONFLICT,
        'conflict',
        'This account cannot be edited in its current state',
      );
    }

    const patch = differingFields(row, changes);
    if (Object.keys(patch).length === 0) {
      return { row, changed: false };
    }

    await this.writeOrConflict(targetUserId, patch);

    if (patch.email !== undefined) {
      // An older self-service message must not undo the admin's decision later (doc "Email uniqueness").
      await this.consumeLiveEmailChallenge(
        targetUserId,
        EmailChangeConsumedReason.AdminOverride,
      );
    }

    if (patch.status === UserStatus.Blocked) {
      // Pending second factors and email changes die with the status (doc 1.3.1 step 12). If the
      // email changed in this same request, its challenge is already `admin_override`; the
      // `consumed_at IS NULL` filter then makes this a no-op, so the more specific reason wins.
      await this.loginChallenges.update(
        { userId: targetUserId, consumedAt: IsNull() },
        {
          consumedAt: () => 'now()',
          consumedReason: LoginChallengeConsumedReason.UserInactive,
        },
      );
      await this.consumeLiveEmailChallenge(
        targetUserId,
        EmailChangeConsumedReason.UserInactive,
      );
      // AFTER the write: the query sees the target as `blocked`, i.e. the state that would be committed.
      await this.policy.assertAdminRemains();
    }

    const updated = await this.users.findOne({
      where: { id: targetUserId },
      select: PROFILE_SELECT,
    });
    return {
      // Same transaction, row still locked by us: it cannot have disappeared.
      row: updated!,
      changed: true,
      statusChange:
        patch.status !== undefined
          ? { from: row.status, to: patch.status }
          : undefined,
    };
  }

  /**
   * One UPDATE of exactly the differing fields; `update()` also sets `updated_at` (@UpdateDateColumn).
   * The unique index on `users.email` is the real race guard: two admins giving two users the same
   * address at the same time both pass any SELECT-first check, but only one UPDATE passes the index.
   */
  private async writeOrConflict(
    targetUserId: string,
    patch: ProfileChanges,
  ): Promise<void> {
    try {
      await this.users.update({ id: targetUserId }, patch);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          'conflict',
          'This email is already in use',
        );
      }
      throw error;
    }
  }

  /** At most one row matches: the partial unique index allows one live challenge per user. */
  private async consumeLiveEmailChallenge(
    userId: string,
    reason: EmailChangeConsumedReason,
  ): Promise<void> {
    await this.emailChallenges.update(
      { userId, consumedAt: IsNull() },
      { consumedAt: () => 'now()', consumedReason: reason },
    );
  }
}

/**
 * Only the sent fields whose value differs from the row: an equal value is not a write.
 * Values are already normalized by the DTO, so `' Ada '` vs stored `'Ada'` and `A@X.COM` vs
 * `a@x.com` compare equal here (doc: "An address that matches the current one … is a no-op").
 */
function differingFields(
  row: ProfileRow,
  changes: ProfileChanges,
): ProfileChanges {
  const patch: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(changes) as [
    UpdatableField,
    unknown,
  ][]) {
    if (value !== undefined && row[field] !== value) {
      patch[field] = value;
    }
  }
  return patch as ProfileChanges;
}
