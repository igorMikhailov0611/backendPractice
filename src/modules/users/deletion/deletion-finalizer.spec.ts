import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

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
import { DeletionFinalizer } from './deletion-finalizer';

// @Transactional() is a no-op; the single real transaction and its CHECKs run in the e2e suite.
jest.mock('typeorm-transactional', () => ({
  ...jest.requireActual<object>('typeorm-transactional'),
  Transactional: () => () => undefined,
}));

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const JOB_ID = 'a'.repeat(32);
const TOMBSTONE = `deleted.${'f'.repeat(32)}@example.invalid`;

describe('DeletionFinalizer (deletion doc 1.3.6)', () => {
  let finalizer: DeletionFinalizer;
  let user: Pick<User, 'id' | 'status' | 'photoKey'> | null;
  let job: Partial<DeletionJob> | null;
  let rolesLeft: number;

  const users = {
    findOne: jest.fn(() => Promise.resolve(user)),
    update: jest.fn(),
  };
  const jobs = {
    findOne: jest.fn(() => Promise.resolve(job)),
    update: jest.fn(),
  };
  const challengeRepos = [0, 1, 2, 3].map(() => ({ delete: jest.fn() }));
  const userRoles = {
    delete: jest.fn(() => Promise.resolve({ affected: rolesLeft })),
  };
  const policy = { lock: jest.fn(), bumpVersion: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    user = { id: USER_ID, status: UserStatus.Deleting, photoKey: null };
    job = {
      id: JOB_ID,
      userId: USER_ID,
      status: DeletionJobStatus.Running,
      tombstoneEmail: TOMBSTONE,
    };
    rolesLeft = 0;

    const moduleRef = await Test.createTestingModule({
      providers: [
        DeletionFinalizer,
        { provide: getRepositoryToken(User), useValue: users },
        { provide: getRepositoryToken(DeletionJob), useValue: jobs },
        {
          provide: getRepositoryToken(RegistrationChallenge),
          useValue: challengeRepos[0],
        },
        {
          provide: getRepositoryToken(LoginChallenge),
          useValue: challengeRepos[1],
        },
        {
          provide: getRepositoryToken(EmailChangeChallenge),
          useValue: challengeRepos[2],
        },
        {
          provide: getRepositoryToken(DeletionChallenge),
          useValue: challengeRepos[3],
        },
        { provide: getRepositoryToken(UserRole), useValue: userRoles },
        { provide: PolicyWriter, useValue: policy },
      ],
    }).compile();
    finalizer = moduleRef.get(DeletionFinalizer);
  });
  afterEach(() => jest.restoreAllMocks());

  it('running + deleting → delete 4 challenge tables, anonymize in ONE update, finish the job', async () => {
    await expect(finalizer.finalize(JOB_ID, USER_ID)).resolves.toBe(
      'finalized',
    );

    expect(policy.lock.mock.invocationCallOrder[0]).toBeLessThan(
      users.findOne.mock.invocationCallOrder[0],
    );
    for (const repo of challengeRepos) {
      expect(repo.delete).toHaveBeenCalledWith({ userId: USER_ID });
    }
    expect(users.update).toHaveBeenCalledTimes(1);
    expect(users.update).toHaveBeenCalledWith(
      { id: USER_ID },
      {
        email: TOMBSTONE,
        displayName: null,
        photoKey: null,
        passwordHash: null,
        status: UserStatus.Deleted,
      },
    );
    expect(jobs.update).toHaveBeenCalledWith(
      { id: JOB_ID },
      expect.objectContaining({
        status: DeletionJobStatus.Succeeded,
        leaseUntil: null,
        nextAttemptAt: null,
      }),
    );
    // No leftover roles: the policy does not change, so no version bump.
    expect(policy.bumpVersion).not.toHaveBeenCalled();
  });

  it('leftover user_roles → deleted AND the version bumped', async () => {
    rolesLeft = 2;
    await finalizer.finalize(JOB_ID, USER_ID);
    expect(policy.bumpVersion).toHaveBeenCalled();
  });

  it('succeeded + deleted already → already_done, no write', async () => {
    user = { id: USER_ID, status: UserStatus.Deleted, photoKey: null };
    job = { ...job, status: DeletionJobStatus.Succeeded };

    await expect(finalizer.finalize(JOB_ID, USER_ID)).resolves.toBe(
      'already_done',
    );
    expect(users.update).not.toHaveBeenCalled();
    expect(jobs.update).not.toHaveBeenCalled();
  });

  it.each([
    ['the job was requeued', DeletionJobStatus.Queued, UserStatus.Deleting],
    ['the user is not deleting', DeletionJobStatus.Running, UserStatus.Active],
  ])('%s → not_running, no write', async (_label, jobStatus, userStatus) => {
    job = { ...job, status: jobStatus };
    user = { id: USER_ID, status: userStatus, photoKey: null };

    await expect(finalizer.finalize(JOB_ID, USER_ID)).resolves.toBe(
      'not_running',
    );
    expect(users.update).not.toHaveBeenCalled();
  });

  it('a missing user or job row → not_running', async () => {
    job = null;
    await expect(finalizer.finalize(JOB_ID, USER_ID)).resolves.toBe(
      'not_running',
    );
    user = null;
    await expect(finalizer.finalize(JOB_ID, USER_ID)).resolves.toBe(
      'not_running',
    );
  });

  it('photo_key still set → photo_present, nothing deleted', async () => {
    user = {
      id: USER_ID,
      status: UserStatus.Deleting,
      photoKey: 'users/x.webp',
    };

    await expect(finalizer.finalize(JOB_ID, USER_ID)).resolves.toBe(
      'photo_present',
    );
    expect(challengeRepos[0].delete).not.toHaveBeenCalled();
    expect(users.update).not.toHaveBeenCalled();
  });
});
