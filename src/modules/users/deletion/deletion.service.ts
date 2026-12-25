import { randomBytes } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { IsNull, Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { isUniqueViolation } from '@/core/database/postgres-errors';
import { ChallengeMethod } from '@/modules/auth/entities/registration-challenge.entity';
import { RegistrationChallenge } from '@/modules/auth/entities/registration-challenge.entity';
import {
  LoginChallenge,
  LoginChallengeConsumedReason,
} from '@/modules/auth/entities/login-challenge.entity';
import { MAX_OTP_ATTEMPTS } from '@/modules/auth/registration.constants';
import { UserRole } from '@/modules/rbac/entities/user-role.entity';
import { PolicyWriter } from '@/modules/rbac/policy-writer.service';

import { decideChallenge } from '../challenges/challenge-decision';
import { DeletionHasher } from '../challenges/deletion-hasher.service';
import type { SubmittedSecret } from '../challenges/submitted-secret';
import {
  DeletionChallenge,
  DeletionConsumedReason,
} from '../entities/deletion-challenge.entity';
import {
  DeletionJob,
  DeletionJobStatus,
} from '../entities/deletion-job.entity';
import {
  EmailChangeChallenge,
  EmailChangeConsumedReason,
} from '../entities/email-change-challenge.entity';
import { User, UserStatus } from '../entities/user.entity';
import {
  consumedDeletionChallengeError,
  deletionUnavailable,
  idempotencyKeyConflict,
  inactiveSession,
  invalidDeletionChallenge,
  jobNotFound,
  userNotFound,
} from './deletion-errors';
import { EraserRegistry } from './eraser-registry';

export type AcceptMode = 'self' | 'admin';

/** What an acceptance endpoint answers with: the job, and how we got it (for the audit line). */
export interface AcceptanceResult {
  job: DeletionJob;
  outcome: 'accepted' | 'repeat' | 'requeued' | 'existing';
}

/** What the locked confirm transaction COMMITTED. Turned into HTTP only after the commit. */
type ConfirmOutcome =
  | { kind: 'accepted' | 'repeat' | 'existing'; job: DeletionJob }
  | { kind: 'not_found' | 'exhausted' | 'expired' | 'user_inactive' }
  | { kind: 'consumed'; reason: DeletionConsumedReason }
  | { kind: 'mismatch'; exhaustedNow: boolean };

/** Statuses an admin may still start a deletion from (doc 1.3.3 step 9). */
const DELETABLE: ReadonlySet<UserStatus> = new Set([
  UserStatus.Pending,
  UserStatus.Active,
  UserStatus.Blocked,
]);

/** `deleted.<32 lowercase hex>@example.invalid`: random, never derived from the original email. */
export function newTombstone(): string {
  return `deleted.${randomBytes(16).toString('hex')}@example.invalid`;
}

/**
 * Acceptance of a deletion, Self and Admin, and the status lookups (deletion doc 1.3.2–1.3.4).
 *
 * LOCK ORDER (plan "Shared infrastructure"): `rbac_policy_state` → `users` row → challenge → job.
 * The policy lock comes first because acceptance drops `user_roles` and checks "an active
 * `rbac@manage` holder remains": blocking (PATCH), role replacement and deletion all serialize on it.
 *
 * Acceptance is ONE transaction (doc 1.6): job + `deleting` + role drop + version bump + challenges.
 * A rollback leaves the user `active`, the challenge usable and no job (doc 1.3.2 → 503 / 409).
 *
 * Logs: event + safe result only (doc 1.5), never a job id, key, receipt, user id or email.
 */
@Injectable()
export class DeletionService {
  private readonly logger = new Logger(DeletionService.name);

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(DeletionJob)
    private readonly jobs: Repository<DeletionJob>,
    @InjectRepository(DeletionChallenge)
    private readonly deletionChallenges: Repository<DeletionChallenge>,
    @InjectRepository(EmailChangeChallenge)
    private readonly emailChallenges: Repository<EmailChangeChallenge>,
    @InjectRepository(LoginChallenge)
    private readonly loginChallenges: Repository<LoginChallenge>,
    @InjectRepository(RegistrationChallenge)
    private readonly registrationChallenges: Repository<RegistrationChallenge>,
    @InjectRepository(UserRole)
    private readonly userRoles: Repository<UserRole>,
    private readonly policy: PolicyWriter,
    private readonly hasher: DeletionHasher,
    private readonly erasers: EraserRegistry,
  ) {}

  // ─────────────────────────────── Self: repeat (doc 1.3.2 step 2) ───────────────────────────────

  /**
   * Runs BEFORE the access check: once the user is `deleting`, the session is dead, yet a client whose
   * 202 got lost must still learn the result (plan: "Decided with the developer").
   * - this key belongs to the same target → that job (202, current status, no challenge check);
   * - to another target → 409;
   * - no job → null: the caller runs the full chain and `confirm()`.
   * Read-only: it never creates or retries a job.
   */
  async findRepeat(
    userId: string,
    jobId: string,
    mode: AcceptMode,
  ): Promise<DeletionJob | null> {
    const job = await this.jobs.findOne({ where: { id: jobId } });
    if (!job) return null;
    // Compared as sent, like OwnershipService: an uppercase id is "another target".
    if (job.userId !== userId) {
      this.logger.warn(`deletion.key_conflict mode=${mode}`);
      throw idempotencyKeyConflict();
    }
    this.logger.log(`deletion.repeat mode=${mode} status=${job.status}`);
    return job;
  }

  // ─────────────────────────────── Self: confirm (doc 1.3.2 steps 4–12) ───────────────────────────────

  /** `userId` is the actor's own id (the controller checked Self). */
  async confirm(
    userId: string,
    jobId: string,
    submitted: SubmittedSecret,
  ): Promise<AcceptanceResult> {
    const outcome = await this.confirmLocked(userId, jobId, submitted);
    const method = `method=${submitted.method}`;

    switch (outcome.kind) {
      case 'accepted':
        this.logger.log(
          `deletion_challenge.consumed reason=confirmed ${method}`,
        );
        this.logAccepted('self');
        return { job: outcome.job, outcome: 'accepted' };
      case 'repeat':
        this.logger.log(
          `deletion.repeat mode=self status=${outcome.job.status}`,
        );
        return { job: outcome.job, outcome: 'repeat' };
      case 'existing':
        // Step 8 (or a challenge already consumed as `job_exists`): the job someone else created.
        this.logger.log(
          `deletion_challenge.consumed reason=job_exists ${method}`,
        );
        return { job: outcome.job, outcome: 'existing' };
      case 'user_inactive':
        this.logger.log(
          `deletion_challenge.consumed reason=user_inactive ${method}`,
        );
        throw inactiveSession();
      case 'mismatch':
        this.logger.log(
          `deletion_challenge.wrong_code ${method} exhausted=${outcome.exhaustedNow}`,
        );
        if (outcome.exhaustedNow) {
          this.logger.log(
            `deletion_challenge.consumed reason=attempts_exhausted ${method}`,
          );
        }
        throw invalidDeletionChallenge();
      case 'expired':
        this.logger.log(`deletion_challenge.expired ${method}`);
        throw invalidDeletionChallenge();
      case 'exhausted':
        this.logger.log(`deletion.refused reason=attempts_exhausted ${method}`);
        throw consumedDeletionChallengeError(
          DeletionConsumedReason.AttemptsExhausted,
        );
      case 'consumed':
        this.logger.log(`deletion.refused reason=${outcome.reason} ${method}`);
        throw consumedDeletionChallengeError(outcome.reason);
      case 'not_found':
        this.logger.log(`deletion.refused reason=not_found ${method}`);
        throw invalidDeletionChallenge();
    }
  }

  /**
   * One transaction that always COMMITS what it decided (`attempts++`, `user_inactive`, `job_exists`),
   * except an acceptance refused by the admin invariant or a key race: those roll back entirely.
   */
  @Transactional()
  private async confirmLocked(
    userId: string,
    jobId: string,
    submitted: SubmittedSecret,
  ): Promise<ConfirmOutcome> {
    await this.policy.lock();
    const user = await this.lockUser(userId);
    const existing = await this.lockJobOf(userId);
    // A concurrent duplicate of the SAME request (both missed `findRepeat`): the first one committed
    // the job while this one waited on the user lock. Same answer as a sequential repeat.
    if (existing?.id === jobId) {
      return { kind: 'repeat', job: existing };
    }

    const challenge = await this.deletionChallenges.findOne({
      where: { id: submitted.challengeId, userId },
      lock: { mode: 'pessimistic_write' },
    });
    const now = new Date();

    const decision = decideChallenge({
      challenge,
      actorUserId: userId,
      submittedMethod: submitted.method,
      userStatus: user?.status ?? null,
      secretMatches:
        challenge !== null &&
        this.hasher.matches(submitted.secret, challenge.secretHash),
      now,
    });

    switch (decision.kind) {
      case 'consumed':
        // Step 5: `job_exists` answers with that job (202), every other reason is refused.
        if (decision.reason === DeletionConsumedReason.JobExists && existing) {
          return { kind: 'existing', job: existing };
        }
        return decision;

      case 'user_inactive':
        // Step 6: the status changed after the access check.
        await this.consume(
          challenge!,
          DeletionConsumedReason.UserInactive,
          now,
        );
        return { kind: 'user_inactive' };

      case 'mismatch':
        // Step 7: an OTP counts; the 5th WRONG entry also consumes it. A magic link has no counter.
        if (challenge!.method === ChallengeMethod.Otp) {
          challenge!.attempts += 1;
          if (challenge!.attempts >= MAX_OTP_ATTEMPTS) {
            challenge!.consumedAt = now;
            challenge!.consumedReason =
              DeletionConsumedReason.AttemptsExhausted;
          }
          await this.deletionChallenges.save(challenge!);
        }
        return { kind: 'mismatch', exhaustedNow: decision.exhaustsNow };

      case 'match':
        if (existing) {
          // Step 8: an admin already accepted a deletion under another key.
          await this.consume(challenge!, DeletionConsumedReason.JobExists, now);
          return { kind: 'existing', job: existing };
        }
        // Consumed first, so the "every other live challenge" sweep inside `accept` skips it.
        await this.consume(challenge!, DeletionConsumedReason.Confirmed, now);
        return {
          kind: 'accepted',
          job: await this.accept(user!, jobId, now),
        };

      default:
        // not_found, exhausted, expired: nothing to write.
        return decision;
    }
  }

  // ─────────────────────────────── Admin: DELETE (doc 1.3.3 steps 5–11) ───────────────────────────────

  /** The controller has checked: header, `users@delete`, not the own id (403), `users@delete_any`. */
  async adminDelete(
    targetUserId: string,
    jobId: string,
  ): Promise<AcceptanceResult> {
    // Step 5: the key already names another target → 409, before any target lookup.
    const keyed = await this.jobs.findOne({
      where: { id: jobId },
      select: { id: true, userId: true },
    });
    if (keyed && keyed.userId !== targetUserId) {
      this.logger.warn('deletion.key_conflict mode=admin');
      throw idempotencyKeyConflict();
    }
    // Not a UUID: no row can match, and the uuid column would raise 22P02 (→ 500).
    if (!isUUID(targetUserId)) {
      throw userNotFound();
    }

    const result = await this.adminLocked(targetUserId, jobId);
    switch (result.outcome) {
      case 'accepted':
        this.logAccepted('admin');
        break;
      case 'requeued':
        this.logger.log('deletion_job.requeued');
        break;
      default:
        this.logger.log(
          `deletion.repeat mode=admin status=${result.job.status}`,
        );
    }
    return result;
  }

  @Transactional()
  private async adminLocked(
    targetUserId: string,
    jobId: string,
  ): Promise<AcceptanceResult> {
    await this.policy.lock();
    const user = await this.lockUser(targetUserId);
    if (!user) {
      throw userNotFound();
    }

    // Step 7: one job per user. A repeat (any key) returns it; `failed` goes back to the queue with
    // the SAME tombstone, so a retry can never produce a second address.
    const existing = await this.lockJobOf(targetUserId);
    if (existing) {
      if (existing.status !== DeletionJobStatus.Failed) {
        return { job: existing, outcome: 'repeat' };
      }
      // A requeue hands the job back to the worker: same rule as a new acceptance.
      this.assertErasersReady();
      await this.jobs.update(
        { id: existing.id },
        {
          status: DeletionJobStatus.Queued,
          attempts: 0,
          nextAttemptAt: () => 'now()',
          leaseUntil: null,
          lastErrorCode: null,
        },
      );
      return { job: await this.reloadJob(existing.id), outcome: 'requeued' };
    }

    // Step 10: `deleting`/`deleted` must always have a job. Without one the data is inconsistent;
    // refuse loudly rather than start a second process on top of whatever happened.
    if (!DELETABLE.has(user.status)) {
      this.logger.error(`deletion.consistency_violation status=${user.status}`);
      throw deletionUnavailable();
    }

    return {
      job: await this.accept(user, jobId, new Date()),
      outcome: 'accepted',
    };
  }

  // ─────────────────────────────── status (doc 1.3.4) ───────────────────────────────

  /** Self branch: the receipt is the job id; a mismatch and an unknown receipt are the same 404. */
  async statusByReceipt(userId: string, receipt: string): Promise<DeletionJob> {
    const job = await this.jobs.findOne({ where: { id: receipt } });
    if (!job || job.userId !== userId) {
      throw jobNotFound();
    }
    return job;
  }

  /** Admin branch, after both permissions: no such user or no job → 404. */
  async statusForAdmin(userId: string): Promise<DeletionJob> {
    const job = isUUID(userId)
      ? await this.jobs.findOne({ where: { userId } })
      : null;
    if (!job) {
      throw jobNotFound();
    }
    return job;
  }

  // ─────────────────────────────── the acceptance itself ───────────────────────────────

  /**
   * Doc 1.3.2 steps 9–11 / 1.3.3 steps 8–9, 11. Runs inside the caller's transaction, with the policy
   * lock and the user lock already held. Any throw rolls the WHOLE acceptance back.
   */
  private async accept(
    user: User,
    jobId: string,
    now: Date,
  ): Promise<DeletionJob> {
    this.assertErasersReady();
    try {
      await this.jobs.insert({
        id: jobId,
        userId: user.id,
        status: DeletionJobStatus.Queued,
        tombstoneEmail: newTombstone(),
        attempts: 0,
        nextAttemptAt: now, // due at once (doc: "on the first run it equals the creation time")
      });
    } catch (error) {
      // The user lock rules out a second job for THIS user, so a clash is on the primary key:
      // another target's request took this key a moment ago.
      if (isUniqueViolation(error)) {
        this.logger.warn('deletion.key_conflict stage=insert');
        throw idempotencyKeyConflict();
      }
      throw error;
    }

    await this.users.update({ id: user.id }, { status: UserStatus.Deleting });
    const { affected } = await this.userRoles.delete({ userId: user.id });
    // The roles are gone: every process must reload its snapshot (immediate end of access).
    await this.policy.bumpVersion();
    // Only an ACTIVE user counts as a holder of `rbac@manage`; a pending or blocked one never did, so
    // dropping their roles cannot break the invariant. Checked AFTER the writes: the query sees the
    // state this transaction would commit. 409 → everything above rolls back.
    if (user.status === UserStatus.Active && (affected ?? 0) > 0) {
      await this.policy.assertAdminRemains();
    }

    await this.consumeEveryChallenge(user.id);
    this.logger.log('deletion.deleting');
    return this.reloadJob(jobId);
  }

  /**
   * Doc 1.4: 503 when "the required eraser configuration is not ready". Checked where a job is created
   * or requeued, inside the acceptance transaction: the throw rolls back everything before it (e.g.
   * the challenge consumed `confirmed`), so the user stays `active` and can retry (doc 1.3.2). A repeat
   * or an existing job is still answered: it starts nothing new.
   */
  private assertErasersReady(): void {
    if (this.erasers.ready) return;
    this.logger.error('deletion.erasers_not_ready');
    throw deletionUnavailable();
  }

  /**
   * Re-reads a job this transaction just wrote. Not `findOneByOrFail`: its EntityNotFoundError puts
   * the criteria (the `jobId`) in the message, and the exception filter logs a 500's stack: doc 1.5
   * forbids `jobId` in logs. A missing row here means broken data, answered like any other
   * consistency violation.
   */
  private async reloadJob(id: string): Promise<DeletionJob> {
    const job = await this.jobs.findOneBy({ id });
    if (!job) {
      this.logger.error('deletion.consistency_violation stage=reload_job');
      throw deletionUnavailable();
    }
    return job;
  }

  /** Doc 1.3.2 step 11 / 1.3.3 step 11: nothing pending may complete for a user being deleted. */
  private async consumeEveryChallenge(userId: string): Promise<void> {
    const live = { userId, consumedAt: IsNull() };
    // Registration challenges have no reason column: `consumed_at` alone ends them.
    await this.registrationChallenges.update(live, {
      consumedAt: () => 'now()',
    });
    await this.loginChallenges.update(live, {
      consumedAt: () => 'now()',
      consumedReason: LoginChallengeConsumedReason.UserInactive,
    });
    await this.emailChallenges.update(live, {
      consumedAt: () => 'now()',
      consumedReason: EmailChangeConsumedReason.UserInactive,
    });
    await this.deletionChallenges.update(live, {
      consumedAt: () => 'now()',
      consumedReason: DeletionConsumedReason.UserInactive,
    });
  }

  // ─────────────────────────────── shared ───────────────────────────────

  private lockUser(userId: string): Promise<User | null> {
    return this.users.findOne({
      where: { id: userId },
      select: { id: true, status: true },
      lock: { mode: 'pessimistic_write' },
    });
  }

  private lockJobOf(userId: string): Promise<DeletionJob | null> {
    return this.jobs.findOne({
      where: { userId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  private async consume(
    challenge: DeletionChallenge,
    reason: DeletionConsumedReason,
    now: Date,
  ): Promise<void> {
    challenge.consumedAt = now;
    challenge.consumedReason = reason;
    await this.deletionChallenges.save(challenge);
  }

  private logAccepted(mode: AcceptMode): void {
    this.logger.log(`deletion.accepted mode=${mode}`);
  }
}
