import { Logger } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ApiException } from '@/core/http/api-exception';
import type { ProtectedChain } from '@/modules/auth/access/protected-chain.service';
import type { AuthCookies } from '@/modules/auth/auth-cookies.service';
import type { OwnershipService } from '@/modules/rbac/ownership.service';

import { DeletionJobStatus } from '../entities/deletion-job.entity';
import type { DeletionChallengeService } from './deletion-challenge.service';
import { DeletionController } from './deletion.controller';
import type { DeletionService } from './deletion.service';

const ME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const KEY = '1'.repeat(32);
const BODY = {
  challengeId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  code: '123456',
};

/**
 * The HTTP decisions of the deletion routes with the services mocked. The real guard chain, pipes and
 * transactions run in test/users-deletion.e2e-spec.ts.
 */
describe('DeletionController', () => {
  const challenges = { start: jest.fn(), resend: jest.fn() };
  const deletion = {
    findRepeat: jest.fn(),
    confirm: jest.fn(),
    adminDelete: jest.fn(),
    statusByReceipt: jest.fn(),
    statusForAdmin: jest.fn(),
  };
  const chain = { run: jest.fn() };
  const ownership = { assertAny: jest.fn() };
  const cookies = { clearAuthCookies: jest.fn() };
  const reply = {} as FastifyReply;
  let controller: DeletionController;

  const job = (status = DeletionJobStatus.Queued) => ({
    id: KEY,
    status,
    createdAt: new Date('2026-12-25T10:00:00Z'),
    updatedAt: new Date('2026-12-25T10:01:00Z'),
    finishedAt: null,
  });

  const request = (
    headers: Record<string, string | string[]> = { 'idempotency-key': KEY },
    extra: Partial<FastifyRequest> = {},
  ) => ({ headers, ...extra }) as unknown as FastifyRequest;

  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as ApiException,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    deletion.findRepeat.mockResolvedValue(null);
    deletion.confirm.mockResolvedValue({ job: job(), outcome: 'accepted' });
    deletion.adminDelete.mockResolvedValue({ job: job(), outcome: 'accepted' });
    chain.run.mockResolvedValue(ME);
    ownership.assertAny.mockResolvedValue(undefined);
    controller = new DeletionController(
      challenges as unknown as DeletionChallengeService,
      deletion as unknown as DeletionService,
      chain as unknown as ProtectedChain,
      ownership as unknown as OwnershipService,
      cookies as unknown as AuthCookies,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  describe('challenge routes', () => {
    it("own id → the service; someone else's id → 403 before any service call", async () => {
      await controller.startChallenge({ userId: ME }, { userId: ME });
      expect(challenges.start).toHaveBeenCalledWith(ME);

      const error = await failure(
        controller.resendChallenge(
          { userId: ME },
          { userId: OTHER },
          { challengeId: 'X' },
        ),
      );
      expect(error.getStatus()).toBe(403);
      expect(challenges.resend).not.toHaveBeenCalled();
    });

    it('resend lowercases the challenge id', async () => {
      await controller.resendChallenge(
        { userId: ME },
        { userId: ME },
        { challengeId: 'ABC' },
      );
      expect(challenges.resend).toHaveBeenCalledWith(ME, 'abc');
    });
  });

  describe('confirm', () => {
    it.each([
      ['missing', {}],
      ['uppercase', { 'idempotency-key': 'A'.repeat(32) }],
      ['too short', { 'idempotency-key': 'a'.repeat(31) }],
      ['sent twice', { 'idempotency-key': [KEY, KEY] }],
    ])(
      'Idempotency-Key %s → 400, nothing else runs',
      async (_label, headers) => {
        const error = await failure(
          controller.confirm({ userId: ME }, BODY, request(headers), reply),
        );
        expect(error.getStatus()).toBe(400);
        expect(deletion.findRepeat).not.toHaveBeenCalled();
      },
    );

    it('a repeat → 202 with the current status, cookies cleared, NO chain and NO challenge check', async () => {
      deletion.findRepeat.mockResolvedValue(job(DeletionJobStatus.Running));

      const res = await controller.confirm(
        { userId: ME },
        BODY,
        request(),
        reply,
      );

      expect(res).toEqual({
        jobId: KEY,
        status: 'running',
        statusUrl: `/users/${ME}/deletion-status`,
      });
      expect(chain.run).not.toHaveBeenCalled();
      expect(deletion.confirm).not.toHaveBeenCalled();
      expect(cookies.clearAuthCookies).toHaveBeenCalledWith(reply);
    });

    it('a new key → the chain with users@delete, then confirm, then cookies cleared', async () => {
      const res = await controller.confirm(
        { userId: ME },
        BODY,
        request(),
        reply,
      );

      expect(chain.run).toHaveBeenCalledWith(
        expect.anything(),
        { permission: 'users', action: 'delete' },
        'DeletionController.confirm',
        { omitActorFromLog: true },
      );
      expect(deletion.confirm).toHaveBeenCalledWith(ME, KEY, {
        challengeId: BODY.challengeId,
        method: 'otp',
        secret: '123456',
      });
      expect(
        cookies.clearAuthCookies.mock.invocationCallOrder[0],
      ).toBeGreaterThan(deletion.confirm.mock.invocationCallOrder[0]);
      expect(res).toMatchObject({ jobId: KEY, status: 'queued' });
    });

    it('the guards already authenticated (request.user set) → the chain is not run twice', async () => {
      await controller.confirm(
        { userId: ME },
        BODY,
        request({ 'idempotency-key': KEY }, { user: { userId: ME } }),
        reply,
      );
      expect(chain.run).not.toHaveBeenCalled();
    });

    it("someone else's id → 403, nothing confirmed, cookies untouched", async () => {
      const error = await failure(
        controller.confirm({ userId: OTHER }, BODY, request(), reply),
      );
      expect(error.getStatus()).toBe(403);
      expect(deletion.confirm).not.toHaveBeenCalled();
      expect(cookies.clearAuthCookies).not.toHaveBeenCalled();
    });

    it('a refused confirm (e.g. 409 last admin) keeps the cookies', async () => {
      deletion.confirm.mockRejectedValue(
        new ApiException(409, 'conflict', 'x'),
      );
      await failure(controller.confirm({ userId: ME }, BODY, request(), reply));
      expect(cookies.clearAuthCookies).not.toHaveBeenCalled();
    });
  });

  describe('adminDelete', () => {
    it('own id → 403 self_confirmation_required, before delete_any', async () => {
      const error = await failure(
        controller.adminDelete({ userId: ME }, { userId: ME }, request()),
      );
      expect(error.getStatus()).toBe(403);
      expect(error.code).toBe('self_confirmation_required');
      expect(ownership.assertAny).not.toHaveBeenCalled();
    });

    it('another id → users@delete_any, then the service', async () => {
      const res = await controller.adminDelete(
        { userId: ME },
        { userId: OTHER },
        request(),
      );

      expect(ownership.assertAny).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: ME,
          anyAction: 'delete_any',
          omitActorFromLog: true,
        }),
      );
      expect(deletion.adminDelete).toHaveBeenCalledWith(OTHER, KEY);
      expect(res.statusUrl).toBe(`/users/${OTHER}/deletion-status`);
    });

    it('no Idempotency-Key → 400 before any permission check', async () => {
      const error = await failure(
        controller.adminDelete({ userId: ME }, { userId: OTHER }, request({})),
      );
      expect(error.getStatus()).toBe(400);
      expect(ownership.assertAny).not.toHaveBeenCalled();
    });
  });

  describe('status', () => {
    const receiptRequest = (receipt: string | string[]) =>
      request(
        { 'deletion-receipt': receipt },
        { routeAccess: { skipAccessCheck: true, required: null } },
      );
    const adminRequest = (userId: string) =>
      request(
        {},
        {
          routeAccess: {
            skipAccessCheck: false,
            required: { permission: 'users', action: 'delete' },
          },
          user: { userId },
        },
      );

    it('receipt branch: the minimal status, ISO dates', async () => {
      deletion.statusByReceipt.mockResolvedValue(job());

      await expect(
        controller.status({ userId: ME }, receiptRequest(KEY)),
      ).resolves.toEqual({
        jobId: KEY,
        status: 'queued',
        createdAt: '2026-12-25T10:00:00.000Z',
        updatedAt: '2026-12-25T10:01:00.000Z',
        finishedAt: null,
      });
      expect(ownership.assertAny).not.toHaveBeenCalled();
    });

    it.each([
      ['malformed', 'xyz'],
      ['sent twice', [KEY, KEY]],
    ])(
      'receipt branch: a %s receipt → 404 without a lookup',
      async (_label, receipt) => {
        const error = await failure(
          controller.status({ userId: ME }, receiptRequest(receipt)),
        );
        expect(error.getStatus()).toBe(404);
        expect(deletion.statusByReceipt).not.toHaveBeenCalled();
      },
    );

    it('admin branch: own id → 403; another id → delete_any, then the lookup', async () => {
      expect(
        (
          await failure(controller.status({ userId: ME }, adminRequest(ME)))
        ).getStatus(),
      ).toBe(403);

      deletion.statusForAdmin.mockResolvedValue(
        job(DeletionJobStatus.Succeeded),
      );
      await controller.status({ userId: OTHER }, adminRequest(ME));
      expect(ownership.assertAny).toHaveBeenCalledWith(
        expect.objectContaining({
          anyAction: 'delete_any',
          op: 'DeletionController.status',
          omitActorFromLog: true,
        }),
      );
      expect(deletion.statusForAdmin).toHaveBeenCalledWith(OTHER);
    });
  });
});
