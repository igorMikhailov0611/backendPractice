import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { In, IsNull } from 'typeorm';

import { StorageAdapter } from '@/core/storage/storage.adapter';
import { REQUIRED_ERASERS } from '@/modules/users/deletion/user-data-eraser';

import { Transformation } from './transformation.entity';
import { TransformationsEraser } from './transformations.eraser';

const USER_ID = '6f1c2d3e-0000-4000-8000-000000000042';
const DONE = { result: 'succeeded', code: 'transformations_deleted' };

const saved = (id: string) => ({ id, storedFileKey: `key-${id}` });

describe('TransformationsEraser', () => {
  let eraser: TransformationsEraser;
  /** Every deletion in the order it happened. */
  let calls: unknown[];
  const repository = { find: jest.fn(), delete: jest.fn() };
  const storage = { delete: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    calls = [];
    repository.find.mockResolvedValue([]);
    repository.delete.mockImplementation((where: unknown) => {
      calls.push(where);
      return Promise.resolve({ affected: 1 });
    });
    storage.delete.mockImplementation((key: string) => {
      calls.push(key);
      return Promise.resolve({ status: 'deleted' });
    });
    const moduleRef = await Test.createTestingModule({
      providers: [
        TransformationsEraser,
        { provide: getRepositoryToken(Transformation), useValue: repository },
        { provide: StorageAdapter, useValue: storage },
      ],
    }).compile();
    eraser = moduleRef.get(TransformationsEraser);
  });

  const rowsWithoutFile = { userId: USER_ID, storedFileKey: IsNull() };

  it('is registered under a name readiness requires', () => {
    expect(REQUIRED_ERASERS).toContain(eraser.name);
  });

  it("no saved files: deletes only this user's rows, never calls storage", async () => {
    expect(await eraser.erase(USER_ID)).toEqual(DONE);
    expect(calls).toEqual([rowsWithoutFile]);
  });

  it('deletes each batch of files before its rows, until none are left', async () => {
    repository.find
      .mockResolvedValueOnce([saved('a'), saved('b')])
      .mockResolvedValueOnce([saved('c')]);

    expect(await eraser.erase(USER_ID)).toEqual(DONE);
    expect(calls).toEqual([
      'key-a',
      'key-b',
      { id: In(['a', 'b']) },
      'key-c',
      { id: In(['c']) },
      rowsWithoutFile,
    ]);
  });

  it('a file that is already gone counts as deleted', async () => {
    repository.find.mockResolvedValueOnce([saved('a')]);
    storage.delete.mockResolvedValue({ status: 'not_found' });

    expect(await eraser.erase(USER_ID)).toEqual(DONE);
    expect(calls).toEqual([{ id: In(['a']) }, rowsWithoutFile]);
  });

  it('storage fails halfway → retry; only the rows of deleted files are gone', async () => {
    repository.find.mockResolvedValueOnce([saved('a'), saved('b')]);
    storage.delete
      .mockResolvedValueOnce({ status: 'deleted' })
      .mockResolvedValueOnce({ status: 'unavailable' });

    expect(await eraser.erase(USER_ID)).toEqual({
      result: 'retryable_failure',
      code: 'storage_unavailable',
    });
    expect(calls).toEqual([{ id: In(['a']) }]);
  });

  it('storage is down completely → retry, no row is touched', async () => {
    repository.find.mockResolvedValueOnce([saved('a')]);
    storage.delete.mockResolvedValue({ status: 'unavailable' });

    expect((await eraser.erase(USER_ID)).result).toBe('retryable_failure');
    expect(calls).toEqual([]);
  });

  it('a database error propagates (the worker turns it into a retry)', async () => {
    repository.delete.mockRejectedValue(new Error('connection lost'));

    await expect(eraser.erase(USER_ID)).rejects.toThrow('connection lost');
  });
});
