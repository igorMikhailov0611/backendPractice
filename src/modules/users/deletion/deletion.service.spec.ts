import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import type { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { LoginChallenge } from '@/modules/auth/entities/login-challenge.entity';
import {
  ChallengeMethod,
  RegistrationChallenge,
} from '@/modules/auth/entities/registration-challenge.entity';
import { UserRole } from '@/modules/rbac/entities/user-role.entity';
import { PolicyWriter } from '@/modules/rbac/policy-writer.service';

import { DeletionHasher } from '../challenges/deletion-hasher.service';
import type { SubmittedSecret } from '../challenges/submitted-secret';
import {
  DeletionChallenge,
  DeletionConsumedReason,
} from '../entities/deletion-challenge.entity';
import {
  DeletionJob,
  DeletionJobStatus,
  TOMBSTONE_PATTERN,
} from '../entities/deletion-job.entity';
import { EmailChangeChallenge } from '../entities/email-change-challenge.entity';
import { User, UserStatus } from '../entities/user.entity';
import { DeletionService, newTombstone } from './deletion.service';
import { EraserRegistry } from './eraser-registry';

// @Transactional() needs a real DataSource: a no-op here. Locks, rollback and the CHECKs are proven
// against Postgres in test/users-deletion.e2e-spec.ts; this pins the decisions and what is written.
jest.mock('typeorm-transactional', () => ({
  ...jest.requireActual<object>('typeorm-transactional'),
  Transactional: () => () => undefined,
}));

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHALLENGE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const KEY = '1'.repeat(32);
const OTHER_KEY = '2'.repeat(32);
const CODE = '123456';
const anyFunction = expect.any(Function) as unknown;

describe('DeletionService', () => {
  let service: DeletionService;
  const hasher = new DeletionHasher({
    get: () => 'd'.repeat(32),
  } as unknown as ConfigService);

  /** Fake tables. `jobs` is keyed by id; `save`/`insert` mutate them like a committed write. */
  let user: Pick<User, 'id' | 'status'> | null;
  let jobs: Map<string, DeletionJob>;
  let challenge: DeletionChallenge | null;
  let rolesDeleted: number;
  let insertError: Error | undefined;

  const job = (overrides: Partial<DeletionJob> = {}): DeletionJob => ({
    id: KEY,
    userId: USER_ID,
    status: DeletionJobStatus.Queued,
    tombstoneEmail: newTombstone(),
    attempts: 0,
    leaseUntil: null,
    nextAttemptAt: new Date(),
    lastErrorCode: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    finishedAt: null,
    ...overrides,
  });

  type JobWhere = { where: { id?: string; userId?: string } };
  const findJob = ({ where }: JobWhere) =>
    Promise.resolve(
      [...jobs.values()].find(
        (j) =>
          (where.id === undefined || j.id === where.id) &&
          (where.userId === undefined || j.userId === where.userId),
      ) ?? null,
    );

  const usersRepo = {
    findOne: jest.fn(() => Promise.resolve(user ? { ...user } : null)),
    update: jest.fn((_where: object, values: Partial<User>) => {
      if (user && values.status) user.status = values.status;
      return Promise.resolve({ affected: 1 });
    }),
  };
  const jobsRepo = {
    findOne: jest.fn(findJob),
    findOneBy: jest.fn(({ id }: { id: string }) =>
      Promise.resolve(jobs.get(id) ?? null),
    ),
    insert: jest.fn((row: Partial<DeletionJob>) => {
      if (insertError) return Promise.reject(insertError);
      jobs.set(row.id!, job(row));
      return Promise.resolve({});
    }),
    update: jest.fn(({ id }: { id: string }, values: Partial<DeletionJob>) => {
      const row = jobs.get(id)!;
      Object.assign(row, values, {
        nextAttemptAt:
          typeof values.nextAttemptAt === 'function'
            ? new Date()
            : row.nextAttemptAt,
      });
      return Promise.resolve({ affected: 1 });
    }),
  };
  const challengesRepo = {
    findOne: jest.fn(({ where }: { where: { id: string; userId: string } }) =>
      Promise.resolve(
        challenge &&
          challenge.id === where.id &&
          challenge.userId === where.userId
          ? challenge
          : null,
      ),
    ),
    save: jest.fn((row: DeletionChallenge) => Promise.resolve(row)),
    update: jest.fn(() => Promise.resolve({ affected: 0 })),
  };
  const emailRepo = { update: jest.fn() };
  const loginRepo = { update: jest.fn() };
  const registrationRepo = { update: jest.fn() };
  const userRolesRepo = {
    delete: jest.fn(() => Promise.resolve({ affected: rolesDeleted })),
  };
  /** EraserRegistry stand-in: only `ready` is read by the service. */
  const erasers = { ready: true };
  const policy = {
    lock: jest.fn(),
    bumpVersion: jest.fn(),
    assertAdminRemains: jest.fn(),
  };

  const liveChallenge = (
    overrides: Partial<DeletionChallenge> = {},
  ): DeletionChallenge => ({
    id: CHALLENGE_ID,
    userId: USER_ID,
    method: ChallengeMethod.Otp,
    secretHash: hasher.hmac(CODE),
    lastSentAt: new Date(Date.now() - 120_000),
    attempts: 0,
    consumedAt: null,
    consumedReason: null,
    createdAt: new Date(),
    ...overrides,
  });

  const otp = (code = CODE): SubmittedSecret => ({
    challengeId: CHALLENGE_ID,
    method: ChallengeMethod.Otp,
    secret: code,
  });

  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as ApiException,
    );

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    user = { id: USER_ID, status: UserStatus.Active };
    jobs = new Map();
    challenge = liveChallenge();
    rolesDeleted = 1;
    insertError = undefined;
    policy.assertAdminRemains.mockResolvedValue(undefined);
    erasers.ready = true;

    const moduleRef = await Test.createTestingModule({
      providers: [
        DeletionService,
        { provide: getRepositoryToken(User), useValue: usersRepo },
        { provide: getRepositoryToken(DeletionJob), useValue: jobsRepo },
        {
          provide: getRepositoryToken(DeletionChallenge),
          useValue: challengesRepo,
        },
        {
          provide: getRepositoryToken(EmailChangeChallenge),
          useValue: emailRepo,
        },
        { provide: getRepositoryToken(LoginChallenge), useValue: loginRepo },
        {
          provide: getRepositoryToken(RegistrationChallenge),
          useValue: registrationRepo,
        },
        { provide: getRepositoryToken(UserRole), useValue: userRolesRepo },
        { provide: PolicyWriter, useValue: policy },
        { provide: DeletionHasher, useValue: hasher },
        { provide: EraserRegistry, useValue: erasers },
      ],
    }).compile();
    service = moduleRef.get(DeletionService);
  });
  afterEach(() => jest.restoreAllMocks());

  it('newTombstone: random, in the documented shape, never derived from anything', () => {
    const a = newTombstone();
    expect(a).toMatch(TOMBSTONE_PATTERN);
    expect(newTombstone()).not.toBe(a);
  });

  describe('findRepeat (doc 1.3.2 step 2, before the access check)', () => {
    it('no job with this key → null', async () => {
      await expect(service.findRepeat(USER_ID, KEY, 'self')).resolves.toBe(
        null,
      );
    });

    it('the same target → that job, without touching any challenge', async () => {
      jobs.set(KEY, job({ status: DeletionJobStatus.Running }));
      await expect(
        service.findRepeat(USER_ID, KEY, 'self'),
      ).resolves.toMatchObject({ id: KEY, status: 'running' });
      expect(challengesRepo.findOne).not.toHaveBeenCalled();
    });

    it('another target (also an uppercase spelling of the same id) → 409', async () => {
      jobs.set(KEY, job());
      expect(
        (await failure(service.findRepeat(OTHER_ID, KEY, 'self'))).getStatus(),
      ).toBe(409);
      expect(
        (
          await failure(service.findRepeat(USER_ID.toUpperCase(), KEY, 'self'))
        ).getStatus(),
      ).toBe(409);
    });
  });

  describe('confirm (doc 1.3.2 steps 4–12)', () => {
    it('match → job, deleting, roles dropped, version bumped, invariant checked, every challenge consumed', async () => {
      const result = await service.confirm(USER_ID, KEY, otp());

      expect(result.outcome).toBe('accepted');
      expect(result.job).toMatchObject({
        id: KEY,
        userId: USER_ID,
        status: 'queued',
        attempts: 0,
      });
      expect(result.job.tombstoneEmail).toMatch(TOMBSTONE_PATTERN);
      expect(policy.lock).toHaveBeenCalled();
      expect(user!.status).toBe(UserStatus.Deleting);
      expect(userRolesRepo.delete).toHaveBeenCalledWith({ userId: USER_ID });
      expect(policy.bumpVersion).toHaveBeenCalled();
      expect(policy.assertAdminRemains).toHaveBeenCalled();
      expect(challenge).toMatchObject({
        consumedReason: DeletionConsumedReason.Confirmed,
      });
      // The sweep of every other live challenge: registration, login, email change, deletion.
      for (const repo of [
        registrationRepo,
        loginRepo,
        emailRepo,
        challengesRepo,
      ]) {
        expect(repo.update).toHaveBeenCalledWith(
          expect.objectContaining({ userId: USER_ID }),
          expect.objectContaining({ consumedAt: anyFunction }),
        );
      }
    });

    it('the policy lock is taken before the user lock (lock order)', async () => {
      await service.confirm(USER_ID, KEY, otp());
      expect(policy.lock.mock.invocationCallOrder[0]).toBeLessThan(
        usersRepo.findOne.mock.invocationCallOrder[0],
      );
    });

    it('a user with no roles: no invariant query needed', async () => {
      rolesDeleted = 0;
      await service.confirm(USER_ID, KEY, otp());
      expect(policy.assertAdminRemains).not.toHaveBeenCalled();
      expect(policy.bumpVersion).toHaveBeenCalled();
    });

    it("the last rbac@manage holder → the invariant 409 propagates (the caller's tx rolls back)", async () => {
      const conflict = new ApiException(409, 'conflict', 'last admin');
      policy.assertAdminRemains.mockRejectedValue(conflict);

      await expect(service.confirm(USER_ID, KEY, otp())).rejects.toBe(conflict);
    });

    it('a concurrent duplicate (this key already committed for this user) → repeat, no challenge read', async () => {
      jobs.set(KEY, job());

      const result = await service.confirm(USER_ID, KEY, otp());

      expect(result.outcome).toBe('repeat');
      expect(challengesRepo.findOne).not.toHaveBeenCalled();
    });

    it('a job under another key + the right code → consume as job_exists, answer with that job', async () => {
      jobs.set(OTHER_KEY, job({ id: OTHER_KEY }));

      const result = await service.confirm(USER_ID, KEY, otp());

      expect(result).toMatchObject({
        outcome: 'existing',
        job: { id: OTHER_KEY },
      });
      expect(challenge!.consumedReason).toBe(DeletionConsumedReason.JobExists);
      expect(jobsRepo.insert).not.toHaveBeenCalled();
    });

    it('a challenge already consumed as job_exists → 202 with the existing job', async () => {
      jobs.set(OTHER_KEY, job({ id: OTHER_KEY }));
      challenge = liveChallenge({
        consumedAt: new Date(),
        consumedReason: DeletionConsumedReason.JobExists,
      });

      await expect(service.confirm(USER_ID, KEY, otp())).resolves.toMatchObject(
        {
          outcome: 'existing',
        },
      );
    });

    it.each([
      [DeletionConsumedReason.Confirmed, 400],
      [DeletionConsumedReason.Replaced, 400],
      [DeletionConsumedReason.UserInactive, 400],
      [DeletionConsumedReason.JobExists, 409], // job_exists without a job: not reachable, still safe
    ])('a challenge consumed as %s → %i', async (reason, status) => {
      challenge = liveChallenge({
        consumedAt: new Date(),
        consumedReason: reason,
      });
      expect(
        (await failure(service.confirm(USER_ID, KEY, otp()))).getStatus(),
      ).toBe(status);
    });

    it('5 OTP entries used → 429', async () => {
      challenge = liveChallenge({ attempts: 5 });
      expect(
        (await failure(service.confirm(USER_ID, KEY, otp()))).getStatus(),
      ).toBe(429);
    });

    it('unknown challenge or the other method → 400', async () => {
      challenge = null;
      expect(
        (await failure(service.confirm(USER_ID, KEY, otp()))).getStatus(),
      ).toBe(400);
      challenge = liveChallenge({ method: ChallengeMethod.MagicLink });
      expect(
        (await failure(service.confirm(USER_ID, KEY, otp()))).getStatus(),
      ).toBe(400);
    });

    it('expired → 400, attempts unchanged, nothing saved', async () => {
      challenge = liveChallenge({ lastSentAt: new Date(Date.now() - 601_000) });
      expect(
        (await failure(service.confirm(USER_ID, KEY, otp()))).getStatus(),
      ).toBe(400);
      expect(challengesRepo.save).not.toHaveBeenCalled();
    });

    it('the user stopped being active → consume as user_inactive, 401', async () => {
      user = { id: USER_ID, status: UserStatus.Blocked };

      const error = await failure(service.confirm(USER_ID, KEY, otp()));

      expect(error.getStatus()).toBe(401);
      expect(challenge!.consumedReason).toBe(
        DeletionConsumedReason.UserInactive,
      );
    });

    it('a wrong OTP: attempts++ (400); the 5th wrong entry also consumes it', async () => {
      expect(
        (
          await failure(service.confirm(USER_ID, KEY, otp('000000')))
        ).getStatus(),
      ).toBe(400);
      expect(challenge!.attempts).toBe(1);

      challenge!.attempts = 4;
      await failure(service.confirm(USER_ID, KEY, otp('000000')));
      expect(challenge).toMatchObject({
        attempts: 5,
        consumedReason: DeletionConsumedReason.AttemptsExhausted,
      });
    });

    it('a wrong magic link: 400 with no counter', async () => {
      challenge = liveChallenge({ method: ChallengeMethod.MagicLink });
      const error = await failure(
        service.confirm(USER_ID, KEY, {
          challengeId: CHALLENGE_ID,
          method: ChallengeMethod.MagicLink,
          secret: 'x'.repeat(43),
        }),
      );
      expect(error.getStatus()).toBe(400);
      expect(challengesRepo.save).not.toHaveBeenCalled();
    });

    it('the key was taken by another target a moment ago (PK clash) → 409', async () => {
      insertError = Object.assign(new Error('duplicate'), {
        driverError: { code: '23505' },
      });
      expect(
        (await failure(service.confirm(USER_ID, KEY, otp()))).getStatus(),
      ).toBe(409);
    });

    it('any other insert failure propagates unchanged (→ rollback, 500/503)', async () => {
      insertError = new Error('connection lost');
      await expect(service.confirm(USER_ID, KEY, otp())).rejects.toBe(
        insertError,
      );
    });
  });

  describe('adminDelete (doc 1.3.3 steps 5–11)', () => {
    it('the key belongs to another target → 409 before any target lookup', async () => {
      jobs.set(KEY, job({ userId: OTHER_ID }));

      expect(
        (await failure(service.adminDelete(USER_ID, KEY))).getStatus(),
      ).toBe(409);
      expect(usersRepo.findOne).not.toHaveBeenCalled();
    });

    it('not a UUID → 404 without a query; no such user → 404', async () => {
      expect(
        (await failure(service.adminDelete('not-a-uuid', KEY))).getStatus(),
      ).toBe(404);
      expect(usersRepo.findOne).not.toHaveBeenCalled();
      user = null;
      expect(
        (await failure(service.adminDelete(USER_ID, KEY))).getStatus(),
      ).toBe(404);
    });

    it.each([UserStatus.Pending, UserStatus.Active, UserStatus.Blocked])(
      'a %s target → accepted',
      async (status) => {
        user = { id: USER_ID, status };
        const result = await service.adminDelete(USER_ID, KEY);
        expect(result.outcome).toBe('accepted');
        expect(user.status).toBe(UserStatus.Deleting);
        // Only an active user can hold rbac@manage.
        expect(policy.assertAdminRemains).toHaveBeenCalledTimes(
          status === UserStatus.Active ? 1 : 0,
        );
      },
    );

    it('an existing job (any key) → repeat, nothing written', async () => {
      jobs.set(
        OTHER_KEY,
        job({ id: OTHER_KEY, status: DeletionJobStatus.Running }),
      );

      const result = await service.adminDelete(USER_ID, KEY);

      expect(result).toMatchObject({
        outcome: 'repeat',
        job: { id: OTHER_KEY },
      });
      expect(jobsRepo.update).not.toHaveBeenCalled();
    });

    it('a failed job → requeued: queued, attempts 0, lease and error cleared, same tombstone', async () => {
      const failed = job({
        status: DeletionJobStatus.Failed,
        attempts: 5,
        lastErrorCode: 'storage_unavailable',
        nextAttemptAt: null,
      });
      const tombstone = failed.tombstoneEmail;
      jobs.set(KEY, failed);
      user = { id: USER_ID, status: UserStatus.Deleting };

      const result = await service.adminDelete(USER_ID, OTHER_KEY);

      expect(result.outcome).toBe('requeued');
      expect(result.job).toMatchObject({
        status: 'queued',
        attempts: 0,
        leaseUntil: null,
        lastErrorCode: null,
        tombstoneEmail: tombstone,
      });
    });

    it.each([UserStatus.Deleting, UserStatus.Deleted])(
      '%s without a job → 503 consistency violation',
      async (status) => {
        user = { id: USER_ID, status };
        expect(
          (await failure(service.adminDelete(USER_ID, KEY))).getStatus(),
        ).toBe(503);
        expect(jobsRepo.insert).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['a new acceptance', () => undefined],
      [
        'a requeue',
        () => {
          jobs.set(KEY, job({ status: DeletionJobStatus.Failed }));
          user = { id: USER_ID, status: UserStatus.Deleting };
        },
      ],
    ])(
      '%s whose job cannot be re-read → 503, and the log line has no jobId (doc 1.5)',
      async (_name, arrange) => {
        arrange();
        jobsRepo.findOneBy.mockResolvedValueOnce(null);
        const error = jest.spyOn(Logger.prototype, 'error');

        const err = await failure(service.adminDelete(USER_ID, OTHER_KEY));

        expect(err.getStatus()).toBe(503);
        expect(error).toHaveBeenCalledWith(
          'deletion.consistency_violation stage=reload_job',
        );
        const logged = error.mock.calls.flat().join(' ');
        expect(logged).not.toContain(KEY);
        expect(logged).not.toContain(OTHER_KEY);
      },
    );
  });

  describe('eraser configuration not ready → 503 (doc 1.4)', () => {
    beforeEach(() => {
      erasers.ready = false;
    });

    it('Self confirm with the right code → 503, no job, the user stays active', async () => {
      const error = jest.spyOn(Logger.prototype, 'error');

      const err = await failure(service.confirm(USER_ID, KEY, otp()));

      expect(err.getStatus()).toBe(503);
      expect(err.code).toBe('service_unavailable');
      expect(jobsRepo.insert).not.toHaveBeenCalled();
      expect(user!.status).toBe(UserStatus.Active);
      expect(policy.bumpVersion).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith('deletion.erasers_not_ready');
    });

    it('admin acceptance of a new target → 503, nothing written', async () => {
      const err = await failure(service.adminDelete(USER_ID, KEY));

      expect(err.getStatus()).toBe(503);
      expect(jobsRepo.insert).not.toHaveBeenCalled();
      expect(user!.status).toBe(UserStatus.Active);
    });

    it('admin requeue of a failed job → 503, the job stays failed', async () => {
      jobs.set(KEY, job({ status: DeletionJobStatus.Failed, attempts: 5 }));
      user = { id: USER_ID, status: UserStatus.Deleting };

      const err = await failure(service.adminDelete(USER_ID, OTHER_KEY));

      expect(err.getStatus()).toBe(503);
      expect(jobsRepo.update).not.toHaveBeenCalled();
      expect(jobs.get(KEY)!.status).toBe(DeletionJobStatus.Failed);
    });

    it('a repeat of an existing job still answers 202: it starts nothing new', async () => {
      jobs.set(KEY, job({ status: DeletionJobStatus.Running }));
      user = { id: USER_ID, status: UserStatus.Deleting };

      const result = await service.adminDelete(USER_ID, OTHER_KEY);

      expect(result).toMatchObject({ outcome: 'repeat', job: { id: KEY } });
    });
  });

  describe('status (doc 1.3.4)', () => {
    it('by receipt: the job of this target', async () => {
      jobs.set(KEY, job());
      await expect(
        service.statusByReceipt(USER_ID, KEY),
      ).resolves.toMatchObject({ id: KEY });
    });

    it('by receipt: unknown, or another target → the same 404', async () => {
      jobs.set(KEY, job());
      const unknown = await failure(
        service.statusByReceipt(USER_ID, OTHER_KEY),
      );
      const mismatch = await failure(service.statusByReceipt(OTHER_ID, KEY));
      expect(unknown.getStatus()).toBe(404);
      expect(mismatch.getResponse()).toEqual(unknown.getResponse());
    });

    it('admin: found / no job / not a UUID', async () => {
      jobs.set(KEY, job());
      await expect(service.statusForAdmin(USER_ID)).resolves.toMatchObject({
        id: KEY,
      });
      expect(
        (await failure(service.statusForAdmin(OTHER_ID))).getStatus(),
      ).toBe(404);
      expect((await failure(service.statusForAdmin('nope'))).getStatus()).toBe(
        404,
      );
    });
  });
});
