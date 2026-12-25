import { HttpStatus, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { UserStatus } from '@/modules/users/entities/user.entity';
import { UsersService } from '@/modules/users/users.service';

import { ChallengeSecrets } from './challenge-secrets.service';
import { ConfirmLoginDto } from './dto/confirm-login.dto';
import {
  LoginChallenge,
  LoginChallengeConsumedReason,
} from './entities/login-challenge.entity';
import { ChallengeMethod } from './entities/registration-challenge.entity';
import { LoginConfirmationService } from './login-confirmation.service';
import { TokenService } from './token.service';

// @Transactional() needs a real DataSource. In unit tests it becomes a no-op decorator.
jest.mock('typeorm-transactional', () => ({
  Transactional: () => () => undefined,
}));

const ATTEMPT_ID = '3f2b8c1e-9d4a-4c6b-8e7f-1a2b3c4d5e6f';
const USER_ID = 'u1';
const CODE = '123456';
const LINK_SECRET = 'q3Jd0Yb8kC1xZr7mW2nE5tLp9sVa4uHf6gKi0oNyR8c';
const PAIR = { accessToken: 'acc', refreshToken: 'ref' };

describe('LoginConfirmationService', () => {
  let service: LoginConfirmationService;
  /** Real HMAC with a test key: the stored hash and the compare are the production code. */
  const secrets = new ChallengeSecrets({
    get: () => 'k'.repeat(32),
  } as unknown as ConfigService);

  /** The one row in our fake table. `save` mutates it in place, like a committed UPDATE would. */
  let row: LoginChallenge | null;
  let userStatus: UserStatus | null;
  const challenges = {
    findOne: jest.fn(
      ({ where }: { where: { id: string; method?: ChallengeMethod } }) =>
        Promise.resolve(
          row &&
            row.id === where.id &&
            (where.method === undefined || row.method === where.method)
            ? row
            : null,
        ),
    ),
    save: jest.fn((c: LoginChallenge) => Promise.resolve(c)),
  };
  const users = {
    lockById: jest.fn(() =>
      Promise.resolve(userStatus ? { id: USER_ID, status: userStatus } : null),
    ),
  };
  const tokens = { signPair: jest.fn() };

  const makeRow = (
    method: ChallengeMethod,
    overrides: Partial<LoginChallenge> = {},
  ): LoginChallenge => ({
    id: ATTEMPT_ID,
    userId: USER_ID,
    method,
    secretHash: secrets.hmac(
      method === ChallengeMethod.Otp ? CODE : LINK_SECRET,
    ),
    lastSentAt: new Date(Date.now() - 60_000),
    attempts: 0,
    consumedAt: null,
    consumedReason: null,
    createdAt: new Date(),
    ...overrides,
  });

  const otp = (code: string): ConfirmLoginDto => ({
    attemptId: ATTEMPT_ID,
    code,
  });
  const link = (secret: string): ConfirmLoginDto => ({
    token: `${ATTEMPT_ID}.${secret}`,
  });

  /** The HTTP status of the thrown error, or 204 on success. */
  const status = (dto: ConfirmLoginDto): Promise<number> =>
    service.confirm(dto).then(
      () => HttpStatus.NO_CONTENT,
      (e: ApiException) => e.getStatus(),
    );

  beforeEach(async () => {
    jest.clearAllMocks();
    tokens.signPair.mockResolvedValue(PAIR);
    userStatus = UserStatus.Active;
    row = makeRow(ChallengeMethod.Otp);

    const moduleRef = await Test.createTestingModule({
      providers: [
        LoginConfirmationService,
        { provide: UsersService, useValue: users },
        { provide: getRepositoryToken(LoginChallenge), useValue: challenges },
        { provide: ChallengeSecrets, useValue: secrets },
        { provide: TokenService, useValue: tokens },
      ],
    }).compile();
    service = moduleRef.get(LoginConfirmationService);
  });

  describe('OTP', () => {
    it('right code → token pair, attempt confirmed', async () => {
      await expect(service.confirm(otp(CODE))).resolves.toEqual(PAIR);
      expect(tokens.signPair).toHaveBeenCalledWith(USER_ID);
      expect(row?.consumedReason).toBe(LoginChallengeConsumedReason.Confirmed);
      expect(row?.consumedAt).toBeInstanceOf(Date);
    });

    it('locks the user BEFORE the challenge (same order as login → no deadlock)', async () => {
      await service.confirm(otp(CODE));

      const lockedChallengeAt = challenges.findOne.mock.invocationCallOrder[1];
      expect(users.lockById.mock.invocationCallOrder[0]).toBeLessThan(
        lockedChallengeAt,
      );
      expect(challenges.findOne.mock.calls[1][0]).toMatchObject({
        lock: { mode: 'pessimistic_write' },
      });
    });

    it('wrong ×4, then right → 204', async () => {
      for (let i = 0; i < 4; i++) {
        expect(await status(otp('000000'))).toBe(HttpStatus.BAD_REQUEST);
      }
      expect(row?.attempts).toBe(4);
      expect(await status(otp(CODE))).toBe(HttpStatus.NO_CONTENT);
    });

    it('wrong ×5 → the 5th is 400 and exhausts; the 6th, even correct, is 429', async () => {
      for (let i = 0; i < 5; i++) {
        expect(await status(otp('000000'))).toBe(HttpStatus.BAD_REQUEST);
      }
      expect(row).toMatchObject({
        attempts: 5,
        consumedReason: LoginChallengeConsumedReason.AttemptsExhausted,
      });

      expect(await status(otp(CODE))).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(tokens.signPair).not.toHaveBeenCalled();
    });

    it('expired → 400, attempts unchanged', async () => {
      row = makeRow(ChallengeMethod.Otp, {
        lastSentAt: new Date(Date.now() - 601_000),
        attempts: 2,
      });

      expect(await status(otp('000000'))).toBe(HttpStatus.BAD_REQUEST);
      expect(await status(otp(CODE))).toBe(HttpStatus.BAD_REQUEST);
      expect(row.attempts).toBe(2);
      expect(row.consumedAt).toBeNull();
    });

    it('replaced attempt → 400, even with the right code', async () => {
      row = makeRow(ChallengeMethod.Otp, {
        consumedAt: new Date(),
        consumedReason: LoginChallengeConsumedReason.Replaced,
      });

      expect(await status(otp(CODE))).toBe(HttpStatus.BAD_REQUEST);
      expect(tokens.signPair).not.toHaveBeenCalled();
    });

    it('confirmed attempt can not be used twice', async () => {
      expect(await status(otp(CODE))).toBe(HttpStatus.NO_CONTENT);
      expect(await status(otp(CODE))).toBe(HttpStatus.BAD_REQUEST);
    });

    it('user blocked meanwhile → 401 invalid_credentials + user_inactive', async () => {
      userStatus = UserStatus.Blocked;

      const error = await service
        .confirm(otp(CODE))
        .catch((e: ApiException) => e);

      expect((error as ApiException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
      expect((error as ApiException).code).toBe('invalid_credentials');
      expect(row?.consumedReason).toBe(
        LoginChallengeConsumedReason.UserInactive,
      );
      expect(tokens.signPair).not.toHaveBeenCalled();
    });

    it('unknown attemptId → 400, nothing locked', async () => {
      row = null;

      expect(await status(otp(CODE))).toBe(HttpStatus.BAD_REQUEST);
      expect(users.lockById).not.toHaveBeenCalled();
    });

    it('signing fails → 503 propagates and the attempt is NOT marked confirmed', async () => {
      tokens.signPair.mockRejectedValue(
        new ApiException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'service_unavailable',
          'x',
        ),
      );

      expect(await status(otp(CODE))).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(row?.consumedAt).toBeNull();
      expect(challenges.save).not.toHaveBeenCalled();
    });
  });

  describe('audit log: userId dropped under deletion (deletion doc 1.5)', () => {
    let lines: string[];
    beforeEach(() => {
      lines = [];
      jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation((m: unknown) => void lines.push(String(m)));
    });
    afterEach(() => jest.restoreAllMocks());

    it.each([UserStatus.Deleting, UserStatus.Deleted])(
      'an attempt the deletion consumed, confirmed by a %s user → no userId',
      async (deletionStatus) => {
        userStatus = deletionStatus;
        row = makeRow(ChallengeMethod.Otp, {
          consumedAt: new Date(),
          consumedReason: LoginChallengeConsumedReason.UserInactive,
        });

        expect(await status(otp(CODE))).toBe(HttpStatus.BAD_REQUEST);

        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(`attemptId=${ATTEMPT_ID} method=otp`);
        expect(lines[0]).not.toContain('userId');
      },
    );

    it('a live attempt for a deleting user → user_inactive, still no userId', async () => {
      userStatus = UserStatus.Deleting;

      expect(await status(otp(CODE))).toBe(HttpStatus.UNAUTHORIZED);

      expect(lines).toEqual([
        `login_challenge.user_inactive attemptId=${ATTEMPT_ID} method=otp`,
      ]);
    });

    it('a blocked user keeps the userId; an unknown owner stays userId=-', async () => {
      userStatus = UserStatus.Blocked;
      await status(otp(CODE));
      row = null;
      await status(otp(CODE));

      expect(lines).toEqual([
        `login_challenge.user_inactive attemptId=${ATTEMPT_ID} userId=${USER_ID} method=otp`,
        `login_challenge.not_found attemptId=${ATTEMPT_ID} userId=- method=otp`,
      ]);
    });
  });

  describe('magic link', () => {
    beforeEach(() => {
      row = makeRow(ChallengeMethod.MagicLink);
    });

    it('right link → token pair, attempt confirmed', async () => {
      await expect(service.confirm(link(LINK_SECRET))).resolves.toEqual(PAIR);
      expect(row?.consumedReason).toBe(LoginChallengeConsumedReason.Confirmed);
    });

    it('wrong link → 400, no counter', async () => {
      const wrong = 'A'.repeat(43);
      for (let i = 0; i < 6; i++) {
        expect(await status(link(wrong))).toBe(HttpStatus.BAD_REQUEST);
      }
      expect(row?.attempts).toBe(0);
      expect(row?.consumedAt).toBeNull();
      expect(await status(link(LINK_SECRET))).toBe(HttpStatus.NO_CONTENT);
    });

    it('an OTP body for a magic-link attempt → 400, as if not found', async () => {
      expect(await status(otp(CODE))).toBe(HttpStatus.BAD_REQUEST);
      expect(users.lockById).not.toHaveBeenCalled();
    });
  });
});
