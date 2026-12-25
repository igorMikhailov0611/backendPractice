import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { ApiException } from '@/core/http/api-exception';

import { OwnershipService } from './ownership.service';
import { RbacService } from './rbac.service';

const ME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OP = 'UsersController.getById';

describe('OwnershipService.assertOwnerOrAny', () => {
  let service: OwnershipService;
  let logs: string[];
  const rbac = { authorize: jest.fn() };

  const check = (ownerUserId: string) =>
    service.assertOwnerOrAny({
      actorUserId: ME,
      ownerUserId,
      permission: 'users',
      anyAction: 'read_any',
      op: OP,
    });

  beforeEach(async () => {
    jest.resetAllMocks();
    logs = [];
    const moduleRef = await Test.createTestingModule({
      providers: [OwnershipService, { provide: RbacService, useValue: rbac }],
    }).compile();
    service = moduleRef.get(OwnershipService);
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((m: string) => void logs.push(m));
    }
  });

  it('own resource → allowed WITHOUT a policy lookup', async () => {
    await expect(check(ME)).resolves.toBeUndefined();
    expect(rbac.authorize).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  });

  it("someone else's, caller holds users@read_any → allowed", async () => {
    rbac.authorize.mockResolvedValue({ allowed: true, version: 3 });

    await expect(check(OTHER)).resolves.toBeUndefined();
    expect(rbac.authorize).toHaveBeenCalledWith(ME, 'users', 'read_any');
  });

  it("someone else's, no users@read_any → 403 permission_denied + audit line", async () => {
    rbac.authorize.mockResolvedValue({ allowed: false, version: 3 });

    const error = await check(OTHER).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiException);
    expect((error as ApiException).getStatus()).toBe(403);
    expect((error as ApiException).code).toBe('permission_denied');
    expect(logs).toContainEqual(
      expect.stringContaining(`ownership.denied actorUserId=${ME} op=${OP}`),
    );
  });

  it('omitActorFromLog: the same 403, and the audit line has no actorUserId (deletion doc 1.5)', async () => {
    rbac.authorize.mockResolvedValue({ allowed: false, version: 3 });

    const error = await service
      .assertAny({
        actorUserId: ME,
        permission: 'users',
        anyAction: 'delete_any',
        op: 'DeletionController.adminDelete',
        omitActorFromLog: true,
      })
      .catch((e: unknown) => e);

    expect((error as ApiException).code).toBe('permission_denied');
    expect(logs).toEqual([
      'ownership.denied op=DeletionController.adminDelete permission=users action=delete_any version=3',
    ]);
  });

  it('compares ids without conversion: the own id in UPPER case is "someone else"', async () => {
    rbac.authorize.mockResolvedValue({ allowed: false, version: 3 });

    await expect(check(ME.toUpperCase())).rejects.toBeInstanceOf(ApiException);
    expect(rbac.authorize).toHaveBeenCalledWith(ME, 'users', 'read_any');
  });

  it('the response message names neither the target nor the missing pair', async () => {
    rbac.authorize.mockResolvedValue({ allowed: false, version: 3 });

    const error = (await check(OTHER).catch((e: unknown) => e)) as Error;

    expect(error.message).not.toContain(OTHER);
    expect(error.message).not.toContain('read_any');
  });

  it('policy unavailable (503) propagates unchanged, never becomes 403', async () => {
    const unavailable = new ApiException(
      503,
      'authorization_unavailable',
      'down',
    );
    rbac.authorize.mockRejectedValue(unavailable);

    await expect(check(OTHER)).rejects.toBe(unavailable);
  });
});
