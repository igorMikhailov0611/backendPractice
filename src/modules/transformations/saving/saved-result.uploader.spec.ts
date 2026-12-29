import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ConfigService } from '@/core/config/config.service';
import { JobScheduler } from '@/core/jobs/job-scheduler.service';
import { StorageAdapter } from '@/core/storage/storage.adapter';
import { KeptFiles } from '@/core/temp/kept-files';

import { Transformation } from '../history/transformation.entity';
import { TransformerRegistry } from '../transformer-registry';
import {
  GIVE_UP_AFTER_HOURS,
  ROW_GRACE_MS,
  SavedResultUploader,
  UPLOAD_BATCH_SIZE,
  UPLOAD_INTERVAL_MS,
} from './saved-result.uploader';
import { storageKeyOf } from './storage-key';

const nameOf = (letter: string) => `${letter.repeat(64)}.json`;
const NAME = nameOf('a');
const KEY = storageKeyOf(NAME);
const BYTES = Buffer.from('{}');
const NOTHING = { available: 0, retry: 0, failed: 0, discarded: 0 };
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-29T12:00:00.000Z');

const row = (letter = 'a', storageStatus = 'pending') => ({
  id: `row-${letter}`,
  userId: 'user-1',
  createdAt: new Date(NOW - 5000),
  type: 'file',
  sourceFormat: 'csv',
  targetFormat: 'json',
  outputSize: 2,
  storageStatus,
  storedFileKey: storageKeyOf(nameOf(letter)),
});
type Row = ReturnType<typeof row>;

/** The decisions and their order. The SQL is proved by test/transformations-save.e2e-spec.ts. */
describe('SavedResultUploader', () => {
  let uploader: SavedResultUploader;
  /** Every change in the order it happened: after a crash, the order decides what is lost. */
  let calls: string[];
  let logged: string[] = [];
  /** The rows of the `pending` queue; an update takes a row out of it, as in the database. */
  let pending: Row[];
  /** What the sweep finds for the names of the local files. */
  let known: Row[];
  const repository = {
    find: jest.fn(),
    existsBy: jest.fn(),
    update: jest.fn(),
    query: jest.fn(),
  };
  const kept = { list: jest.fn(), read: jest.fn(), remove: jest.fn() };
  const storage = { write: jest.fn(), delete: jest.fn() };
  const registry = { find: jest.fn() };
  const scheduler = { every: jest.fn() };
  /** Days; strings, as ConfigService returns them. */
  let config: Record<string, string>;

  /** Logs the call, then answers. */
  const step = (name: string, result?: unknown) => () => {
    calls.push(name);
    return Promise.resolve(result);
  };
  interface FindOptions {
    where: { id?: { value: string[] } };
    take?: number;
  }
  const saveLine = (letter: string, result: string) =>
    expect.stringMatching(
      `^transformation.save userId=user-1 transformationId=row-${letter} size=2 result=${result}( durationMs=\\d+)?$`,
    ) as string;

  beforeEach(async () => {
    jest.resetAllMocks();
    calls = [];
    config = {
      TRANSFORM_RESULT_RETENTION_DAYS: '90',
      TRANSFORM_HISTORY_RETENTION_DAYS: '90',
    };
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((line: string) => void logged.push(line));
    }
    repository.query.mockResolvedValue([]);
    pending = [row()];
    known = [];
    repository.find.mockImplementation(({ where, take }: FindOptions) => {
      if (!where.id) return Promise.resolve(known);
      const waiting = where.id.value;
      return Promise.resolve(
        pending.filter(({ id }) => !waiting.includes(id)).slice(0, take),
      );
    });
    repository.existsBy.mockResolvedValue(true);
    repository.update.mockImplementation(({ id }: { id: string }) => {
      calls.push('row');
      const affected = pending.some((r) => r.id === id) ? 1 : 0;
      pending = pending.filter((r) => r.id !== id);
      return Promise.resolve({ affected });
    });
    kept.list.mockResolvedValue([]);
    kept.read.mockResolvedValue({ status: 'found', bytes: BYTES });
    kept.remove.mockImplementation(step('remove local'));
    storage.write.mockImplementation(step('write', { status: 'written' }));
    storage.delete.mockImplementation(step('delete', { status: 'deleted' }));
    registry.find.mockReturnValue({ contentType: 'application/json' });

    const moduleRef = await Test.createTestingModule({
      providers: [
        SavedResultUploader,
        { provide: getRepositoryToken(Transformation), useValue: repository },
        { provide: KeptFiles, useValue: kept },
        { provide: StorageAdapter, useValue: storage },
        { provide: TransformerRegistry, useValue: registry },
        { provide: JobScheduler, useValue: scheduler },
        {
          provide: ConfigService,
          useValue: { get: (key: string) => config[key] },
        },
      ],
    }).compile();
    uploader = moduleRef.get(SavedResultUploader);
    logged = []; // without Nest's own start-up line
  });
  afterEach(() => {
    // Whatever happened, a key opens the file: it must never be in a log.
    expect(logged.join('\n')).not.toContain('a'.repeat(64));
    jest.restoreAllMocks();
  });

  it('schedules one pass every 15 seconds', async () => {
    uploader.onApplicationBootstrap();

    expect(scheduler.every).toHaveBeenCalledWith(
      'saved-result-upload',
      UPLOAD_INTERVAL_MS,
      expect.any(Function),
    );
    const [[, , tick]] = scheduler.every.mock.calls as [
      [string, number, () => Promise<unknown>],
    ];
    expect(await tick()).toEqual({ ...NOTHING, available: 1 });
  });

  it('nothing is waiting → does nothing', async () => {
    pending = [];

    expect(await uploader.tick()).toEqual(NOTHING);
    expect(calls).toEqual([]);
    expect(logged).toEqual([]);
  });

  describe('a pending row', () => {
    it('storage first, then the row, the local copy last', async () => {
      expect(await uploader.tick()).toEqual({ ...NOTHING, available: 1 });

      expect(calls).toEqual(['write', 'row', 'remove local']);
      expect(storage.write).toHaveBeenCalledWith(
        KEY,
        BYTES,
        'application/json',
      );
      // Only from `pending`: a row that was given up meanwhile must not come back.
      expect(repository.update).toHaveBeenCalledWith(
        { id: 'row-a', storageStatus: 'pending' },
        {
          storageStatus: 'available',
          // Not NOW + 90 days: the row goes 90 days after it was created, 5 s earlier.
          storedFileUntil: new Date(NOW - 5000 + 90 * DAY_MS),
        },
      );
      expect(logged).toEqual([saveLine('a', 'success')]);
    });

    it('a file period shorter than the history period counts from the upload', async () => {
      config.TRANSFORM_RESULT_RETENTION_DAYS = '7';

      await uploader.tick();

      expect(repository.update).toHaveBeenCalledWith(expect.anything(), {
        storageStatus: 'available',
        storedFileUntil: new Date(NOW + 7 * DAY_MS),
      });
    });

    it('its format no longer exists → stored with a neutral content type', async () => {
      registry.find.mockReturnValue(undefined);

      await uploader.tick();

      expect(storage.write).toHaveBeenCalledWith(
        KEY,
        BYTES,
        'application/octet-stream',
      );
    });

    it('the local copy is lost → error at once: waiting would not bring it back', async () => {
      kept.read.mockResolvedValue({ status: 'missing' });

      expect(await uploader.tick()).toEqual({ ...NOTHING, failed: 1 });

      expect(calls).toEqual(['row']);
      expect(repository.update).toHaveBeenCalledWith(
        { id: 'row-a', storageStatus: 'pending' },
        // Not the key: an earlier upload may have arrived.
        { storageStatus: 'error', storageErrorCode: 'copy_lost' },
      );
      expect(logged).toEqual([saveLine('a', 'copy_lost')]);
    });

    it('the local copy is there but cannot be read → retry, the row does not change', async () => {
      kept.read.mockResolvedValue({ status: 'unavailable' });

      expect(await uploader.tick()).toEqual({ ...NOTHING, retry: 1 });
      expect(calls).toEqual([]);
    });

    it('storage is down → the row and the local copy stay for the next pass', async () => {
      storage.write.mockImplementation(
        step('write', { status: 'unavailable' }),
      );

      expect(await uploader.tick()).toEqual({ ...NOTHING, retry: 1 });
      expect(calls).toEqual(['write']);
      expect(logged).toEqual([saveLine('a', 'retry')]);
    });

    it('the row update fails → the local copy stays', async () => {
      repository.update.mockRejectedValue(new Error('connection lost'));

      await expect(uploader.tick()).rejects.toThrow('connection lost');
      expect(calls).toEqual(['write']);
    });

    /** The row leaves the queue while its file is being uploaded. */
    const goneDuringUpload = () =>
      storage.write.mockImplementation(() => {
        calls.push('write');
        pending = [];
        return Promise.resolve({ status: 'written' });
      });

    it('the account was deleted during the upload → the new object is deleted too', async () => {
      goneDuringUpload();
      repository.existsBy.mockResolvedValue(false);

      expect(await uploader.tick()).toEqual({ ...NOTHING, discarded: 1 });
      expect(calls).toEqual(['write', 'row', 'delete', 'remove local']);
    });

    it('it was given up during the upload → the object stays, its row knows the key', async () => {
      goneDuringUpload();

      await uploader.tick();

      expect(calls).toEqual(['write', 'row', 'remove local']);
    });
  });

  describe('many pending rows', () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ ...row(), id: `row-${i}` }));

    it('works through every batch', async () => {
      pending = many(UPLOAD_BATCH_SIZE + 5);

      expect(await uploader.tick()).toEqual({
        ...NOTHING,
        available: UPLOAD_BATCH_SIZE + 5,
      });
    });

    it('one that must be retried does not stop the others, and is tried once per pass', async () => {
      pending = many(UPLOAD_BATCH_SIZE + 5);
      storage.write.mockResolvedValueOnce({ status: 'unavailable' });

      expect(await uploader.tick()).toEqual({
        ...NOTHING,
        retry: 1,
        available: UPLOAD_BATCH_SIZE + 4,
      });
      expect(storage.write).toHaveBeenCalledTimes(UPLOAD_BATCH_SIZE + 5);
      expect(pending.map(({ id }) => id)).toEqual(['row-0']);
    });

    it('a whole batch fails → storage is down: the pass stops', async () => {
      pending = many(UPLOAD_BATCH_SIZE + 5);
      storage.write.mockResolvedValue({ status: 'unavailable' });

      expect(await uploader.tick()).toEqual({
        ...NOTHING,
        retry: UPLOAD_BATCH_SIZE,
      });
    });
  });

  describe('a local file no pending row is waiting for', () => {
    beforeEach(() => (pending = []));
    const aged = (ageMs: number) =>
      kept.list.mockResolvedValue([{ name: NAME, ageMs }]);

    it('young → its request may still be writing the row: not even looked up', async () => {
      aged(ROW_GRACE_MS - 1);

      expect(await uploader.tick()).toEqual(NOTHING);
      expect(calls).toEqual([]);
    });

    it('old, without a row → the object goes first, then the local copy', async () => {
      aged(ROW_GRACE_MS);

      expect(await uploader.tick()).toEqual({ ...NOTHING, discarded: 1 });
      expect(calls).toEqual(['delete', 'remove local']);
      expect(storage.delete).toHaveBeenCalledWith(KEY);
    });

    it('old, without a row, but storage is down → it stays: it is the only note of the object', async () => {
      aged(ROW_GRACE_MS);
      storage.delete.mockResolvedValue({ status: 'unavailable' });

      expect(await uploader.tick()).toEqual({ ...NOTHING, retry: 1 });
      expect(calls).toEqual([]);
    });

    it.each(['available', 'error'])(
      'old, its row is already %s → only the local copy goes',
      async (status) => {
        aged(ROW_GRACE_MS);
        known = [row('a', status)];

        expect(await uploader.tick()).toEqual({ ...NOTHING, discarded: 1 });
        expect(calls).toEqual(['remove local']);
      },
    );

    it('old, but its row is still pending → untouched', async () => {
      aged(ROW_GRACE_MS);
      known = [row()];

      expect(await uploader.tick()).toEqual(NOTHING);
      expect(calls).toEqual([]);
    });
  });

  it('gives up after 24 hours and logs each one', async () => {
    pending = [];
    repository.query.mockResolvedValue(
      ['y', 'z'].map((letter) => ({
        id: `row-${letter}`,
        user_id: 'user-1',
        output_size: 2,
      })),
    );

    expect(await uploader.tick()).toEqual({ ...NOTHING, failed: 2 });
    expect(repository.query).toHaveBeenCalledWith(expect.any(String), [
      GIVE_UP_AFTER_HOURS,
    ]);
    expect(logged).toEqual([
      saveLine('y', 'storage_unavailable'),
      saveLine('z', 'storage_unavailable'),
    ]);
  });
});
