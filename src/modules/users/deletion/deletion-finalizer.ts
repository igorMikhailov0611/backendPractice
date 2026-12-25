import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { LoginChallenge } from '@/modules/auth/entities/login-challenge.entity';
import { RegistrationChallenge } from '@/modules/auth/entities/registration-challenge.entity';
import { UserRole } from '@/modules/rbac/entities/user-role.entity';
import { PolicyWriter } from '@/modules/rbac/policy-writer.service';

import { DeletionChallenge } from '../entities/deletion-challenge.entity';
import {
  DeletionJob,
  DeletionJobStatus,
} from '../entities/deletion-job.entity';
import { EmailChangeChallenge } from '../entities/email-change-challenge.entity';
import { User, UserStatus } from '../entities/user.entity';

/**
 * - `finalized`:     this run anonymized the row and finished the job;
 * - `already_done`:  `succeeded` + `deleted` already: an idempotent success with no changes;
 * - `not_running`:   the job is no longer ours (the lease expired and another run took it over, or an
 *                    admin requeued it). Nothing is written; the caller stores nothing either;
 * - `photo_present`: `photo_key` is still set, so the photo eraser has not finished. Retryable.
 */
export type FinalizeResult =
  | 'finalized'
  | 'already_done'
  | 'not_running'
  | 'photo_present';

/**
 * The final anonymization (deletion doc 1.3.6): ONE transaction, run only after every eraser succeeded.
 * The original email is released only when it commits, so a half-deleted account never frees its
 * address for someone else.
 */
@Injectable()
export class DeletionFinalizer {
  private readonly logger = new Logger(DeletionFinalizer.name);

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(DeletionJob)
    private readonly jobs: Repository<DeletionJob>,
    @InjectRepository(RegistrationChallenge)
    private readonly registrationChallenges: Repository<RegistrationChallenge>,
    @InjectRepository(LoginChallenge)
    private readonly loginChallenges: Repository<LoginChallenge>,
    @InjectRepository(EmailChangeChallenge)
    private readonly emailChallenges: Repository<EmailChangeChallenge>,
    @InjectRepository(DeletionChallenge)
    private readonly deletionChallenges: Repository<DeletionChallenge>,
    @InjectRepository(UserRole)
    private readonly userRoles: Repository<UserRole>,
    private readonly policy: PolicyWriter,
  ) {}

  @Transactional()
  async finalize(jobId: string, userId: string): Promise<FinalizeResult> {
    // Step 1: policy → user → job, the same order as acceptance (no deadlock with an admin requeue).
    await this.policy.lock();
    const user = await this.users.findOne({
      where: { id: userId },
      select: { id: true, status: true, photoKey: true },
      lock: { mode: 'pessimistic_write' },
    });
    const job = await this.jobs.findOne({
      where: { id: jobId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!user || !job) {
      return 'not_running';
    }
    if (
      job.status === DeletionJobStatus.Succeeded &&
      user.status === UserStatus.Deleted
    ) {
      return 'already_done';
    }
    if (
      job.status !== DeletionJobStatus.Running ||
      user.status !== UserStatus.Deleting
    ) {
      return 'not_running';
    }

    // Step 2: the photo eraser clears `photo_key` only after storage confirmed the object is gone.
    if (user.photoKey !== null) {
      return 'photo_present';
    }

    // Step 3: physically delete every challenge (they only ever pointed at the old identity).
    for (const repository of [
      this.registrationChallenges,
      this.loginChallenges,
      this.emailChallenges,
      this.deletionChallenges,
    ] as Repository<{ userId: string }>[]) {
      await repository.delete({ userId });
    }

    // Step 4: acceptance already dropped the roles; only a leftover (a race with a role write before
    // the status guard existed, a manual insert) changes the policy, so bump only then.
    const { affected } = await this.userRoles.delete({ userId });
    if ((affected ?? 0) > 0) {
      await this.policy.bumpVersion();
    }

    // Step 5: ONE update, so CHK_users_password_hash (null hash ⇒ deleted, no name, no photo) holds.
    await this.users.update(
      { id: userId },
      {
        email: job.tombstoneEmail,
        displayName: null,
        photoKey: null,
        passwordHash: null,
        status: UserStatus.Deleted,
      },
    );

    // Step 6: the job is finished and immutable from now on.
    await this.jobs.update(
      { id: jobId },
      {
        status: DeletionJobStatus.Succeeded,
        finishedAt: () => 'now()',
        leaseUntil: null,
        nextAttemptAt: null,
        lastErrorCode: null,
      },
    );
    this.logger.log('deletion.deleted');
    return 'finalized';
  }
}
