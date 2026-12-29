import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { JobScheduler } from '@/core/jobs/job-scheduler.service';
import { StorageAdapter } from '@/core/storage/storage.adapter';
import { KeptFiles } from '@/core/temp/kept-files';

import { Transformation } from '../history/transformation.entity';
import { TransformerRegistry } from '../transformer-registry';
import {
  GIVE_UP_AFTER_HOURS,
  ROW_GRACE_MS,
  SavedResultUploader,
  UPLOAD_INTERVAL_MS,
} from './saved-result.uploader';
import { storageKeyOf } from './storage-key';

const NAME = `${'a'.repeat(64)}.json`;
const KEY = storageKeyOf(NAME);
const BYTES = Buffer.from('{}');
const NOTHING = { stored: 0, retry: 0, waiting: 0, discarded: 0, failed: 0 };

const row = (storageStatus: string) => ({
  id: 'row-1',
  type: 'file',
  sourceFormat: 'csv',
  targetFormat: 'json',
  storageStatus,
});

/** The decisions and their order. The SQL is proved by test/transformations-save.e2e-spec.ts. */
describe('SavedResultUploader', () => {
  let uploader: SavedResultUploader;
  /** Every change in the order it happened: after a crash, the order decides what is lost. */
  let calls: string[];
  let logged: string[] = [];
  const repository = {
    findOneBy: jest.fn(),
    update: jest.fn(),
    query: jest.fn(),
  };
  const kept = { list: jest.fn(), read: jest.fn(), remove: jest.fn() };
  const storage = { write: jest.fn(), delete: jest.fn() };
  const registry = { find: jest.fn() };
  const scheduler = { every: jest.fn() };

  /** Logs the call, then answers. */
  const step = (name: string, result?: unknown) => () => {
    calls.push(name);
    return Promise.resolve(result);
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    calls = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((line: string) => void logged.push(line));
    }
    repository.query.mockResolvedValue([]);
    repository.findOneBy.mockResolvedValue(row('pending'));
    repository.update.mockImplementation(step('row', { affected: 1 }));
    kept.list.mockResolvedValue([{ name: NAME, ageMs: 0 }]);
    kept.read.mockResolvedValue(BYTES);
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
    expect(await tick()).toEqual({ ...NOTHING, stored: 1 });
  });

  it('nothing is waiting → does nothing', async () => {
    kept.list.mockResolvedValue([]);

    expect(await uploader.tick()).toEqual(NOTHING);
    expect(calls).toEqual([]);
  });

  describe('a pending result', () => {
    it('storage first, then the row, the local copy last', async () => {
      expect(await uploader.tick()).toEqual({ ...NOTHING, stored: 1 });

      expect(calls).toEqual(['write', 'row', 'remove local']);
      expect(repository.findOneBy).toHaveBeenCalledWith({ storageKey: KEY });
      expect(storage.write).toHaveBeenCalledWith(
        KEY,
        BYTES,
        'application/json',
      );
      // Only from `pending`: a row that was given up meanwhile must not come back.
      expect(repository.update).toHaveBeenCalledWith(
        { id: 'row-1', storageStatus: 'pending' },
        { storageStatus: 'stored' },
      );
      expect(logged).toEqual(['transformation.saved transformationId=row-1']);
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

    it('storage is down → the row and the local copy stay for the next pass', async () => {
      storage.write.mockImplementation(
        step('write', { status: 'unavailable' }),
      );

      expect(await uploader.tick()).toEqual({ ...NOTHING, retry: 1 });
      expect(calls).toEqual(['write']);
    });

    it('the local copy cannot be read → retry, nothing is uploaded', async () => {
      kept.read.mockResolvedValue(null);

      expect(await uploader.tick()).toEqual({ ...NOTHING, retry: 1 });
      expect(calls).toEqual([]);
    });

    it('the row update fails → the local copy stays', async () => {
      repository.update.mockRejectedValue(new Error('connection lost'));

      await expect(uploader.tick()).rejects.toThrow('connection lost');
      expect(calls).toEqual(['write']);
    });

    it('the account was deleted during the upload → the new object is deleted too', async () => {
      repository.findOneBy
        .mockResolvedValueOnce(row('pending'))
        .mockResolvedValueOnce(null);
      repository.update.mockImplementation(step('row', { affected: 0 }));

      expect(await uploader.tick()).toEqual({ ...NOTHING, discarded: 1 });
      expect(calls).toEqual(['write', 'row', 'delete', 'remove local']);
    });

    it('it was given up during the upload → the object stays for retention, its row knows the key', async () => {
      repository.findOneBy
        .mockResolvedValueOnce(row('pending'))
        .mockResolvedValueOnce(row('failed'));
      repository.update.mockImplementation(step('row', { affected: 0 }));

      await uploader.tick();

      expect(calls).toEqual(['write', 'row', 'remove local']);
    });
  });

  it.each(['stored', 'failed'])(
    'the row is already %s → only the local copy is removed',
    async (status) => {
      repository.findOneBy.mockResolvedValue(row(status));

      expect(await uploader.tick()).toEqual({ ...NOTHING, discarded: 1 });
      expect(calls).toEqual(['remove local']);
    },
  );

  describe('a file without a row', () => {
    beforeEach(() => repository.findOneBy.mockResolvedValue(null));
    const aged = (ageMs: number) =>
      kept.list.mockResolvedValue([{ name: NAME, ageMs }]);

    it('is young → its request may still be writing the row, so wait', async () => {
      aged(ROW_GRACE_MS - 1);

      expect(await uploader.tick()).toEqual({ ...NOTHING, waiting: 1 });
      expect(calls).toEqual([]);
    });

    it('is old → the object goes first, then the local copy', async () => {
      aged(ROW_GRACE_MS);

      expect(await uploader.tick()).toEqual({ ...NOTHING, discarded: 1 });
      expect(calls).toEqual(['delete', 'remove local']);
      expect(storage.delete).toHaveBeenCalledWith(KEY);
    });

    it('is old, but storage is down → the local copy stays: it is the only note of the object', async () => {
      aged(ROW_GRACE_MS);
      storage.delete.mockResolvedValue({ status: 'unavailable' });

      expect(await uploader.tick()).toEqual({ ...NOTHING, retry: 1 });
      expect(calls).toEqual([]);
    });
  });

  it('one file that must be retried does not stop the next one', async () => {
    const other = `${'b'.repeat(64)}.json`;
    kept.list.mockResolvedValue([
      { name: NAME, ageMs: 0 },
      { name: other, ageMs: 0 },
    ]);
    storage.write.mockResolvedValueOnce({ status: 'unavailable' });

    expect(await uploader.tick()).toEqual({ ...NOTHING, retry: 1, stored: 1 });
    expect(kept.remove.mock.calls).toEqual([[other]]);
  });

  it('gives up after 24 hours, even without a local file, and logs each one', async () => {
    kept.list.mockResolvedValue([]);
    repository.query.mockResolvedValue([{ id: 'row-8' }, { id: 'row-9' }]);

    expect(await uploader.tick()).toEqual({ ...NOTHING, failed: 2 });
    expect(repository.query).toHaveBeenCalledWith(expect.any(String), [
      GIVE_UP_AFTER_HOURS,
    ]);
    expect(logged).toEqual([
      'transformation.save_failed transformationId=row-8',
      'transformation.save_failed transformationId=row-9',
    ]);
  });
});
