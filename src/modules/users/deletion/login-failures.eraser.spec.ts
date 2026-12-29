import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ConfigService } from '@/core/config/config.service';
import { auditEmailHash } from '@/modules/auth/audit-email-hash';
import { LoginFailure } from '@/modules/auth/entities/login-failure.entity';
import { LoginFailures } from '@/modules/auth/login-failures.service';

import { User } from '../entities/user.entity';
import { LoginFailuresEraser } from './login-failures.eraser';
import type { UserDataEraser } from './user-data-eraser';

const USER_ID = '6f1c2d3e-0000-4000-8000-000000000042';
const JOB_ID = 'a'.repeat(32);
const KEY = 'k'.repeat(32);
const EMAIL = 'leaving@example.com';

describe('LoginFailuresEraser', () => {
  let eraser: UserDataEraser; // the contract, as the worker calls it
  const users = { findOne: jest.fn() };
  const failures = { delete: jest.fn() };
  const config = { get: jest.fn(() => KEY) };

  beforeEach(async () => {
    jest.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        LoginFailuresEraser,
        { provide: getRepositoryToken(User), useValue: users },
        { provide: getRepositoryToken(LoginFailure), useValue: failures },
        { provide: ConfigService, useValue: config },
      ],
    }).compile();
    eraser = moduleRef.get(LoginFailuresEraser);
  });

  it('is registered under the name readiness requires, keyed by AUDIT_EMAIL_HMAC_KEY', () => {
    expect(eraser.name).toBe('login_failures');
    expect(config.get).toHaveBeenCalledWith('AUDIT_EMAIL_HMAC_KEY');
  });

  it("deletes every row of the account's CURRENT email hash (all IPs) → succeeded", async () => {
    users.findOne.mockResolvedValue({ id: USER_ID, email: EMAIL });
    failures.delete.mockResolvedValue({ affected: 3 });

    expect(await eraser.erase(USER_ID, JOB_ID)).toEqual({
      result: 'succeeded',
      code: 'login_failures_deleted',
    });
    expect(failures.delete).toHaveBeenCalledWith({
      emailHash: auditEmailHash(KEY, EMAIL),
    });
  });

  it('uses exactly the hash the login limiter stores (else it would delete nothing)', async () => {
    users.findOne.mockResolvedValue({ id: USER_ID, email: EMAIL });
    const limiter = new LoginFailures(
      {} as never,
      config as unknown as ConfigService,
    );

    await eraser.erase(USER_ID, JOB_ID);

    expect(failures.delete).toHaveBeenCalledWith({
      emailHash: limiter.emailHash(EMAIL),
    });
  });

  it('idempotent: nothing left to delete is still succeeded', async () => {
    users.findOne.mockResolvedValue({ id: USER_ID, email: EMAIL });
    failures.delete.mockResolvedValue({ affected: 0 });

    expect((await eraser.erase(USER_ID, JOB_ID)).result).toBe('succeeded');
  });

  it('no user row → succeeded without a delete', async () => {
    users.findOne.mockResolvedValue(null);

    expect(await eraser.erase(USER_ID, JOB_ID)).toEqual({
      result: 'succeeded',
      code: 'no_user',
    });
    expect(failures.delete).not.toHaveBeenCalled();
  });

  it('a database error propagates (the worker turns it into a retry)', async () => {
    users.findOne.mockResolvedValue({ id: USER_ID, email: EMAIL });
    failures.delete.mockRejectedValue(new Error('connection lost'));

    await expect(eraser.erase(USER_ID, JOB_ID)).rejects.toThrow(
      'connection lost',
    );
  });
});
