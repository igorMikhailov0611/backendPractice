import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { In } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { JobScheduler } from '@/core/jobs/job-scheduler.service';
import { StorageAdapter } from '@/core/storage/storage.adapter';

import { Transformation } from './transformation.entity';
import {
  RETENTION_BATCH_SIZE,
  RETENTION_INTERVAL_MS,
  RETENTION_ROW_BATCH_SIZE,
  TransformationRetention,
} from './transformation.retention';

const due = (id: string) => ({
  id,
  user_id: 'user-1',
  output_size: 2,
  stored_file_key: `key-${id}`,
});
const oldRow = (id: string) => ({
  id,
  user_id: 'user-1',
  output_size: null,
});
type Due = ReturnType<typeof due>;
type OldRow = ReturnType<typeof oldRow>;

const NOTHING = { files: 0, rows: 0, skipped: 0 };
const HOURS = 90 * 24;

/** The decisions and their order. The SQL is proved by test/transformations-retention.e2e-spec.ts. */
describe('TransformationRetention', () => {
  let retention: TransformationRetention;
  /** Every change in the order it happened. */
  let calls: unknown[];
  let logged: string[] = [];
  /** What each kind of query returns, one batch after another; then nothing. */
  let files: Due[][];
  let rowsWithFile: Due[][];
  let rowsWithoutFile: OldRow[][];
  /** The parameters of every query, by kind. */
  let asked: Record<'files' | 'rowsWithFile' | 'rowsWithoutFile', unknown[][]>;
  const repository = { query: jest.fn(), update: jest.fn(), delete: jest.fn() };
  const storage = { delete: jest.fn() };
  const scheduler = { every: jest.fn() };
  const config = { get: jest.fn() };

  const unavailable = (...keys: string[]) =>
    storage.delete.mockImplementation((key: string) => {
      calls.push(key);
      const status = keys.includes(key) ? 'unavailable' : 'deleted';
      return Promise.resolve({ status });
    });
  const cleared = (...ids: string[]) => ({
    clear: { id: In(ids), storageStatus: 'available' },
  });
  const deleted = (...ids: string[]) => ({ delete: { id: In(ids) } });
  const line = (target: string, id: string, size: string, result: string) =>
    expect.stringMatching(
      `^transformation.delete target=${target} userId=user-1 transformationId=${id} size=${size} result=${result} durationMs=\\d+$`,
    ) as string;

  beforeEach(async () => {
    jest.resetAllMocks();
    calls = [];
    files = [];
    rowsWithFile = [];
    rowsWithoutFile = [];
    asked = { files: [], rowsWithFile: [], rowsWithoutFile: [] };
    for (const level of ['log', 'warn'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((text: string) => void logged.push(text));
    }
    repository.query.mockImplementation((sql: string, params: unknown[]) => {
      // A copy: the job goes on filling its list of skipped ids.
      const copy = params.map((p) =>
        Array.isArray(p) ? [...(p as string[])] : p,
      );
      if (sql.includes('stored_file_until <= now()')) {
        asked.files.push(copy);
        return Promise.resolve(files.shift() ?? []);
      }
      if (sql.includes('stored_file_key IS NOT NULL')) {
        asked.rowsWithFile.push(copy);
        return Promise.resolve(rowsWithFile.shift() ?? []);
      }
      asked.rowsWithoutFile.push(copy);
      const batch = rowsWithoutFile.shift() ?? [];
      if (batch.length > 0) calls.push(`rows ${batch.length}`);
      return Promise.resolve(batch);
    });
    unavailable();
    repository.update.mockImplementation((where: unknown) => {
      calls.push({ clear: where });
      return Promise.resolve({ affected: 1 });
    });
    repository.delete.mockImplementation((where: unknown) => {
      calls.push({ delete: where });
      return Promise.resolve({ affected: 1 });
    });
    // A string, as ConfigService returns it.
    config.get.mockImplementation((key: string) =>
      key === 'TRANSFORM_HISTORY_RETENTION_DAYS' ? '90' : undefined,
    );

    const moduleRef = await Test.createTestingModule({
      providers: [
        TransformationRetention,
        { provide: getRepositoryToken(Transformation), useValue: repository },
        { provide: StorageAdapter, useValue: storage },
        { provide: JobScheduler, useValue: scheduler },
        { provide: ConfigService, useValue: config },
      ],
    }).compile();
    retention = moduleRef.get(TransformationRetention);
    logged = []; // without Nest's own start-up line
  });
  afterEach(() => jest.restoreAllMocks());

  it('is scheduled daily and also at the start', async () => {
    retention.onApplicationBootstrap();

    expect(scheduler.every).toHaveBeenCalledWith(
      'transformation-retention',
      RETENTION_INTERVAL_MS,
      expect.any(Function),
      { atStart: true },
    );
    const [[, , tick]] = scheduler.every.mock.calls as [
      [string, number, () => Promise<unknown>],
    ];
    expect(await tick()).toEqual(NOTHING);
  });

  it('nothing is due → one query per pass, no change, no log line', async () => {
    expect(await retention.tick()).toEqual(NOTHING);

    expect(asked).toEqual({
      files: [[[], RETENTION_BATCH_SIZE]],
      rowsWithFile: [[[], RETENTION_BATCH_SIZE, HOURS]],
      rowsWithoutFile: [[HOURS, RETENTION_ROW_BATCH_SIZE]],
    });
    expect(calls).toEqual([]);
    expect(logged).toEqual([]);
  });

  describe('files past their own period', () => {
    it('deletes each batch of files before its rows change, until nothing is due', async () => {
      files = [[due('a'), due('b')], [due('c')]];

      expect(await retention.tick()).toEqual({ files: 3, rows: 0, skipped: 0 });

      expect(calls).toEqual([
        'key-a',
        'key-b',
        cleared('a', 'b'),
        'key-c',
        cleared('c'),
      ]);
      // Together, or the CHECK constraint refuses the update.
      expect(repository.update).toHaveBeenCalledWith(cleared('c').clear, {
        storageStatus: 'not_requested',
        storedFileKey: null,
        storedFileUntil: null,
      });
      // Exact lines: a key opens the file and must never be in one.
      expect(logged).toEqual([
        line('file', 'a', '2', 'success'),
        line('file', 'b', '2', 'success'),
        line('file', 'c', '2', 'success'),
      ]);
    });

    it('a file that is already gone counts as deleted', async () => {
      files = [[due('a')]];
      storage.delete.mockResolvedValue({ status: 'not_found' });

      expect(await retention.tick()).toEqual({ files: 1, rows: 0, skipped: 0 });
      expect(calls).toEqual([cleared('a')]);
    });

    it('a file that cannot be deleted keeps its row and is left out of every later batch', async () => {
      files = [[due('a'), due('b')], [due('c')]];
      unavailable('key-a');

      expect(await retention.tick()).toEqual({ files: 2, rows: 0, skipped: 1 });

      expect(calls).toEqual([
        'key-a',
        'key-b',
        cleared('b'),
        'key-c',
        cleared('c'),
      ]);
      expect(asked.files.map(([skipped]) => skipped)).toEqual([
        [],
        ['a'],
        ['a'],
      ]);
      // Also in the second pass: its file would fail again.
      expect(asked.rowsWithFile[0][0]).toEqual(['a']);
      expect(logged[0]).toEqual(line('file', 'a', '2', 'storage_unavailable'));
    });
  });

  describe('rows past the history period', () => {
    it('with a file: the file goes first, then the row', async () => {
      rowsWithFile = [[due('a'), due('b')], [due('c')]];

      expect(await retention.tick()).toEqual({ files: 0, rows: 3, skipped: 0 });

      expect(calls).toEqual([
        'key-a',
        'key-b',
        deleted('a', 'b'),
        'key-c',
        deleted('c'),
      ]);
      expect(logged[0]).toEqual(line('history', 'a', '2', 'success'));
    });

    it('with a file that cannot be deleted: the row stays', async () => {
      rowsWithFile = [[due('a'), due('b')]];
      unavailable('key-a');

      expect(await retention.tick()).toEqual({ files: 0, rows: 1, skipped: 1 });

      expect(calls).toEqual(['key-a', 'key-b', deleted('b')]);
    });

    it('without a file: whole batches, no storage call, until one is not full', async () => {
      const full = Array.from({ length: RETENTION_ROW_BATCH_SIZE }, (_, i) =>
        oldRow(`r${i}`),
      );
      rowsWithoutFile = [full, [oldRow('last')]];

      expect(await retention.tick()).toEqual({
        files: 0,
        rows: RETENTION_ROW_BATCH_SIZE + 1,
        skipped: 0,
      });

      expect(asked.rowsWithoutFile).toHaveLength(2);
      expect(storage.delete).not.toHaveBeenCalled();
      expect(logged.at(-1)).toEqual(line('history', 'last', 'null', 'success'));
    });
  });

  it('storage is down: each file pass stops after one batch, rows without a file still go', async () => {
    files = [[due('a'), due('b')], [due('never')]];
    rowsWithFile = [[due('c')], [due('never')]];
    rowsWithoutFile = [[oldRow('d')]];
    unavailable('key-a', 'key-b', 'key-c');

    expect(await retention.tick()).toEqual({ files: 0, rows: 1, skipped: 3 });

    expect(calls).toEqual(['key-a', 'key-b', 'key-c', 'rows 1']);
  });

  it('a database error propagates (the scheduler logs it, the next run starts again)', async () => {
    files = [[due('a')]];
    repository.update.mockRejectedValue(new Error('connection lost'));

    await expect(retention.tick()).rejects.toThrow('connection lost');
  });
});
