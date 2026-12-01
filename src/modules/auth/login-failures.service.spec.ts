import { createHmac } from 'node:crypto';

import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ConfigService } from '@/core/config/config.service';

import { LoginFailure } from './entities/login-failure.entity';
import { LoginFailures } from './login-failures.service';

/**
 * Unit level: the hashing and what gets written. The window query itself is SQL, so it is
 * checked against real Postgres (manual check in step 6, e2e in step 15), not against a mock.
 */
describe('LoginFailures', () => {
  const KEY = 'h'.repeat(32);
  const deleteQuery = {
    delete: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    execute: jest.fn(),
  };
  const repo = {
    insert: jest.fn(),
    createQueryBuilder: jest.fn(() => deleteQuery),
  };
  let failures: LoginFailures;

  beforeEach(async () => {
    jest.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        LoginFailures,
        { provide: getRepositoryToken(LoginFailure), useValue: repo },
        { provide: ConfigService, useValue: { get: () => KEY } },
      ],
    }).compile();
    failures = moduleRef.get(LoginFailures);
  });

  describe('emailHash', () => {
    it('is HMAC-SHA256 with AUDIT_EMAIL_HMAC_KEY, 64 lowercase hex chars', () => {
      const expected = createHmac('sha256', KEY)
        .update('a@example.com')
        .digest('hex');

      expect(failures.emailHash('a@example.com')).toBe(expected);
      expect(failures.emailHash('a@example.com')).toMatch(/^[0-9a-f]{64}$/);
    });

    it('differs from a plain SHA-256 (cannot be rebuilt from a list of emails without the key)', () => {
      const plain = createHmac('sha256', '')
        .update('a@example.com')
        .digest('hex');

      expect(failures.emailHash('a@example.com')).not.toBe(plain);
    });
  });

  describe('record', () => {
    it('stores the hash and the IP, never the raw email', async () => {
      await failures.record('a@example.com', '203.0.113.7');

      expect(repo.insert).toHaveBeenCalledWith({
        emailHash: failures.emailHash('a@example.com'),
        ip: '203.0.113.7',
      });
      expect(JSON.stringify(repo.insert.mock.calls)).not.toContain(
        'a@example.com',
      );
    });

    it("then deletes only this pair's rows that left the window", async () => {
      await failures.record('a@example.com', '203.0.113.7');

      expect(deleteQuery.where).toHaveBeenCalledWith(expect.any(String), {
        emailHash: failures.emailHash('a@example.com'),
        ip: '203.0.113.7',
      });
      expect(deleteQuery.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('now()'),
        { minutes: 15 },
      );
      expect(deleteQuery.execute).toHaveBeenCalled();
    });
  });
});
