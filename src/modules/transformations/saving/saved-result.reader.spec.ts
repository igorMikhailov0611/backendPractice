import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';

import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import type { ConfigService } from '@/core/config/config.service';
import { StorageAdapter } from '@/core/storage/storage.adapter';
import { TempWorkspaces } from '@/core/temp/temp-workspace';

import { ownAccess } from '../history/history-access';
import { Transformation } from '../history/transformation.entity';
import { TransformerRegistry } from '../transformer-registry';
import { SavedResultReader } from './saved-result.reader';

const USER_ID = '6f1c2d3e-0000-4000-8000-000000000042';
const ITEM_ID = '6f1c2d3e-0000-4000-8000-000000000001';
const KEY = 'transformations/secret-key.json';
const CONTENT = '{"a":1}';

const row = (
  storageStatus: string,
  storedFileKey: string | null = KEY,
  storedFileUntil: Date | null = null,
) => ({
  id: ITEM_ID,
  userId: USER_ID,
  type: 'file',
  sourceFormat: 'csv',
  targetFormat: 'json',
  storageStatus,
  storedFileKey,
  storedFileUntil,
});
/** An `available` row that expires in `ms` from now. */
const available = (ms = 60_000) =>
  row('available', KEY, new Date(Date.now() + ms));

/**
 * The temp folder is real: "readable after its file is deleted" is a promise of the file system. HTTP
 * and the owner check in SQL are proved by test/transformations-download.e2e-spec.ts.
 */
describe('SavedResultReader', () => {
  let reader: SavedResultReader;
  let base: string;
  let root: string;
  let errors: string[];
  let client: AbortController;
  const repository = { findOneBy: jest.fn() };
  const storage = { read: jest.fn() };
  const registry = { find: jest.fn() };

  /** What storage returns. `size` is what it announces, which may be a lie. */
  const found = (stream: Readable, size = CONTENT.length) => {
    storage.read.mockResolvedValue({ status: 'found', stream, size });
    return stream;
  };
  const open = (userId = USER_ID, itemId = ITEM_ID) =>
    reader.open(ownAccess(userId), itemId, client.signal);
  const UNAVAILABLE = { status: 503, code: 'service_unavailable' };

  beforeEach(async () => {
    jest.resetAllMocks();
    base = await mkdtemp(join(tmpdir(), 'saved-result-reader-spec-'));
    root = join(base, 'root');
    client = new AbortController();
    repository.findOneBy.mockResolvedValue(available());
    registry.find.mockReturnValue({
      contentType: 'application/json',
      extension: 'json',
    });
    found(Readable.from([Buffer.from(CONTENT)]));

    const moduleRef = await Test.createTestingModule({
      providers: [
        SavedResultReader,
        { provide: getRepositoryToken(Transformation), useValue: repository },
        { provide: StorageAdapter, useValue: storage },
        { provide: TransformerRegistry, useValue: registry },
        {
          provide: TempWorkspaces,
          useValue: new TempWorkspaces({
            get: () => root,
          } as unknown as ConfigService),
        },
      ],
    }).compile();
    reader = moduleRef.get(SavedResultReader);
    errors = [];
    jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((line: string) => void errors.push(line));
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(base, { recursive: true, force: true });
    expect(errors.join('\n')).not.toContain('secret-key');
  });

  describe('an available result', () => {
    it('gives its content, size, type and a neutral file name', async () => {
      const { stream, ...file } = await open();

      expect(await text(stream)).toBe(CONTENT);
      expect(file).toEqual({
        size: CONTENT.length,
        contentType: 'application/json',
        fileName: 'converted.json',
      });
      expect(storage.read).toHaveBeenCalledWith(KEY);
      expect(errors).toEqual([]);
    });

    it('before the client reads: storage is finished and the temp file is deleted, yet readable', async () => {
      const source = found(Readable.from([Buffer.from(CONTENT)]));

      const { stream } = await open();

      expect(source.destroyed).toBe(true);
      expect(await readdir(root)).toEqual([]);
      expect(await text(stream)).toBe(CONTENT);
    });

    it('its format no longer exists → still downloadable, as a plain binary', async () => {
      registry.find.mockReturnValue(undefined);

      const { stream, ...file } = await open();
      stream.destroy();

      expect(file).toMatchObject({
        contentType: 'application/octet-stream',
        fileName: 'converted.bin',
      });
    });
  });

  describe('no file to give: storage is not asked', () => {
    afterEach(() => expect(storage.read).not.toHaveBeenCalled());

    it('unknown item → 404; the owner is part of the query', async () => {
      repository.findOneBy.mockResolvedValue(null);

      await expect(open()).rejects.toMatchObject({
        status: 404,
        code: 'not_found',
      });
      expect(repository.findOneBy).toHaveBeenCalledWith({
        id: ITEM_ID,
        userId: USER_ID,
      });
    });

    it.each([
      ['user', 'not-a-uuid', ITEM_ID],
      ['item', USER_ID, 'not-a-uuid'],
    ])(
      'the %s id is not a UUID → 404 without a query (Postgres would fail: 500)',
      async (_name, userId, itemId) => {
        await expect(open(userId, itemId)).rejects.toMatchObject({
          status: 404,
          code: 'not_found',
        });
        expect(repository.findOneBy).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['pending', KEY, 409, 'file_not_ready'],
      ['error', KEY, 404, 'not_found'],
      ['not_requested', null, 404, 'not_found'], // never saved, or cleaned up
    ])('state %s → its own answer', async (state, key, status, code) => {
      repository.findOneBy.mockResolvedValue(row(state, key));

      await expect(open()).rejects.toMatchObject({ status, code });
    });

    it('expired, but not deleted yet → 404 from the exact moment on', async () => {
      const until = new Date('2027-01-01T00:00:00.000Z');
      repository.findOneBy.mockResolvedValue(row('available', KEY, until));
      jest.spyOn(Date, 'now').mockReturnValue(until.getTime());

      await expect(open()).rejects.toMatchObject({
        status: 404,
        code: 'not_found',
      });
    });
  });

  describe('storage problems → 503', () => {
    it('the file is missing: our fault, so not a 404, and it is logged', async () => {
      storage.read.mockResolvedValue({ status: 'not_found' });

      await expect(open()).rejects.toMatchObject(UNAVAILABLE);
      expect(errors).toEqual([
        `transformation.file_missing transformationId=${ITEM_ID}`,
      ]);
    });

    it('storage is down: not logged again, the adapter has done it', async () => {
      storage.read.mockResolvedValue({ status: 'unavailable' });

      await expect(open()).rejects.toMatchObject(UNAVAILABLE);
      expect(errors).toEqual([]);
    });

    const failed = `transformation.download_failed transformationId=${ITEM_ID} error=`;

    it('the connection breaks halfway: no temp file is left, and the log has the error name only', async () => {
      found(
        Readable.from(
          (function* () {
            yield Buffer.from('half');
            throw new TypeError('socket hang up at /bucket/secret-key');
          })(),
        ),
      );

      await expect(open()).rejects.toMatchObject(UNAVAILABLE);
      expect(errors).toEqual([`${failed}TypeError`]);
      expect(await readdir(root)).toEqual([]);
    });

    it.each([
      ['less', CONTENT.length + 1],
      ['more', CONTENT.length - 1],
    ])('it sends %s than announced', async (_name, announced) => {
      found(Readable.from([Buffer.from(CONTENT)]), announced);

      await expect(open()).rejects.toMatchObject(UNAVAILABLE);
      expect(errors).toEqual([`${failed}Error`]);
      expect(await readdir(root)).toEqual([]);
    });

    it('no temp folder: the storage stream is closed, or its connection would leak', async () => {
      await writeFile(root, 'a file where the folder should be');
      const source = found(Readable.from([Buffer.from(CONTENT)]));

      await expect(open()).rejects.toMatchObject(UNAVAILABLE);
      expect(source.destroyed).toBe(true);
    });
  });

  it('the client leaves during the copy → the copy stops, cleaned up, and it is no error', async () => {
    const source = found(
      new Readable({
        read() {
          this.push('x'); // never ends by itself
          client.abort();
        },
      }),
      1e9,
    );

    await expect(open()).rejects.toMatchObject({
      status: 400,
      message: 'The request was aborted',
    });
    expect(source.destroyed).toBe(true);
    expect(await readdir(root)).toEqual([]);
    expect(errors).toEqual([]);
  });
});
