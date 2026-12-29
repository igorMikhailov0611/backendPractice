import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { In, IsNull, Not } from 'typeorm';

import { JobScheduler } from '@/core/jobs/job-scheduler.service';
import { StorageAdapter } from '@/core/storage/storage.adapter';

import { Transformation } from '../history/transformation.entity';
import {
  RETENTION_BATCH_SIZE,
  RETENTION_DAYS,
  RETENTION_INTERVAL_MS,
  SavedResultRetention,
} from './saved-result.retention';

const due = (id: string) => ({ id, storage_key: `key-${id}` });

/** The decisions and their order. The SQL is proved by test/transformations-retention.e2e-spec.ts. */
describe('SavedResultRetention', () => {
  let retention: SavedResultRetention;
  /** Every change in the order it happened: a key, or the condition of a row update. */
  let calls: unknown[];
  let logged: string[] = [];
  /** The ids each query was told to leave out. */
  let skippedInQuery: string[][];
  const repository = { query: jest.fn(), update: jest.fn() };
  const storage = { delete: jest.fn() };
  const scheduler = { every: jest.fn() };

  /** What the queries return, one batch after another; then nothing. */
  const batches = (...found: ReturnType<typeof due>[][]) =>
    repository.query.mockImplementation(
      (_sql: string, [, skipped]: [number, string[]]) => {
        skippedInQuery.push([...skipped]); // a copy: the job goes on filling its array
        return Promise.resolve(found.shift() ?? []);
      },
    );
  const unavailable = (...keys: string[]) =>
    storage.delete.mockImplementation((key: string) => {
      calls.push(key);
      const status = keys.includes(key) ? 'unavailable' : 'deleted';
      return Promise.resolve({ status });
    });
  const expired = (...ids: string[]) => ({
    id: In(ids),
    storageKey: Not(IsNull()),
  });

  beforeEach(async () => {
    jest.resetAllMocks();
    calls = [];
    skippedInQuery = [];
    jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((line: string) => void logged.push(line));
    batches();
    unavailable();
    repository.update.mockImplementation((where: unknown) => {
      calls.push(where);
      return Promise.resolve({ affected: 1 });
    });

    const moduleRef = await Test.createTestingModule({
      providers: [
        SavedResultRetention,
        { provide: getRepositoryToken(Transformation), useValue: repository },
        { provide: StorageAdapter, useValue: storage },
        { provide: JobScheduler, useValue: scheduler },
      ],
    }).compile();
    retention = moduleRef.get(SavedResultRetention);
    logged = []; // without Nest's own start-up line
  });
  afterEach(() => jest.restoreAllMocks());

  it('is scheduled daily and also at the start', async () => {
    retention.onApplicationBootstrap();

    expect(scheduler.every).toHaveBeenCalledWith(
      'saved-result-retention',
      RETENTION_INTERVAL_MS,
      expect.any(Function),
      { atStart: true },
    );
    const [[, , tick]] = scheduler.every.mock.calls as [
      [string, number, () => Promise<unknown>],
    ];
    expect(await tick()).toEqual({ expired: 0, skipped: 0 });
  });

  it('nothing is due → one query, no log line', async () => {
    expect(await retention.tick()).toEqual({ expired: 0, skipped: 0 });

    expect(repository.query).toHaveBeenCalledTimes(1);
    expect(repository.query).toHaveBeenCalledWith(expect.any(String), [
      RETENTION_DAYS,
      [],
      RETENTION_BATCH_SIZE,
    ]);
    expect(calls).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('deletes each batch of files before its rows change, until nothing is due', async () => {
    batches([due('a'), due('b')], [due('c')]);

    expect(await retention.tick()).toEqual({ expired: 3, skipped: 0 });

    expect(calls).toEqual([
      'key-a',
      'key-b',
      expired('a', 'b'),
      'key-c',
      expired('c'),
    ]);
    // Together, or the CHECK constraint refuses the update.
    expect(repository.update).toHaveBeenCalledWith(expired('c'), {
      storageStatus: 'expired',
      storageKey: null,
    });
    // Counts only: a key opens the file.
    expect(logged).toEqual(['transformation.retention expired=3 skipped=0']);
  });

  it('a file that is already gone counts as deleted', async () => {
    batches([due('a')]);
    storage.delete.mockResolvedValue({ status: 'not_found' });

    expect(await retention.tick()).toEqual({ expired: 1, skipped: 0 });
    expect(calls).toEqual([expired('a')]);
  });

  it('a file that cannot be deleted keeps its row and is left out of the next batches', async () => {
    batches([due('a'), due('b')], [due('c')]);
    unavailable('key-a');

    expect(await retention.tick()).toEqual({ expired: 2, skipped: 1 });

    expect(calls).toEqual([
      'key-a',
      'key-b',
      expired('b'),
      'key-c',
      expired('c'),
    ]);
    expect(skippedInQuery).toEqual([[], ['a'], ['a']]);
  });

  it('a whole batch fails → storage is down: stops, no row changes', async () => {
    batches([due('a'), due('b')], [due('c')]);
    unavailable('key-a', 'key-b', 'key-c');

    expect(await retention.tick()).toEqual({ expired: 0, skipped: 2 });

    expect(calls).toEqual(['key-a', 'key-b']);
    expect(logged).toEqual(['transformation.retention expired=0 skipped=2']);
  });

  it('a database error propagates (the scheduler logs it, the next run starts again)', async () => {
    batches([due('a')]);
    repository.update.mockRejectedValue(new Error('connection lost'));

    await expect(retention.tick()).rejects.toThrow('connection lost');
  });
});
