import { randomUUID } from 'node:crypto';

import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import {
  Transformation,
  TransformationStatus,
  TransformationType,
} from '@/modules/transformations/history/transformation.entity';
import {
  type FinishedAttempt,
  TransformationRecorder,
} from '@/modules/transformations/history/transformation-recorder';
import { UserStatus } from '@/modules/users/entities/user.entity';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';

/**
 * The history table and its writer against real Postgres (transformations plan, step A3). The CHECKs and
 * the row lock exist only in the database, so a mocked repository could not prove any of this.
 */
describe('transformations history (e2e, step A3)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let recorder: TransformationRecorder;
  let userId: string;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
    recorder = app.get(TransformationRecorder);
  });
  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetDatabase(app);
    overrideConfig(app, { REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false' });
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: {
        email: `history-${randomUUID()}@example.com`,
        password: 'correct horse 42',
      },
    });
    expect(res.statusCode).toBe(201);
    userId = res.json<{ id: string }>().id;
  });
  afterEach(() => jest.restoreAllMocks());

  const attempt = (over: Partial<FinishedAttempt> = {}): FinishedAttempt => ({
    id: randomUUID(),
    userId,
    type: TransformationType.File,
    sourceFormat: 'csv',
    targetFormat: 'json',
    inputSize: 15,
    startedAt: new Date('2026-12-28T10:00:00.000Z'),
    durationMs: 250,
    outcome: { status: 'success', outputSize: 30 },
    ...over,
  });
  const rows = () => db.getRepository(Transformation).find();

  describe('record()', () => {
    it('success → sizes, no error code, completed_at = start + duration', async () => {
      const done = attempt();

      expect(await recorder.record(done)).toBe('recorded');

      expect(await rows()).toEqual([
        {
          id: done.id,
          userId,
          type: TransformationType.File,
          sourceFormat: 'csv',
          targetFormat: 'json',
          status: TransformationStatus.Success,
          inputSize: 15,
          outputSize: 30,
          durationMs: 250,
          errorCode: null,
          createdAt: new Date('2026-12-28T10:00:00.000Z'),
          completedAt: new Date('2026-12-28T10:00:00.250Z'),
          storedFileKey: null,
          storageStatus: 'not_requested',
          storedFileUntil: null,
          storageErrorCode: null,
        },
      ]);
    });

    it('error → the safe code, no output size', async () => {
      await recorder.record(
        attempt({ outcome: { status: 'error', errorCode: 'invalid_syntax' } }),
      );

      expect(await rows()).toMatchObject([
        {
          status: TransformationStatus.Error,
          errorCode: 'invalid_syntax',
          outputSize: null,
        },
      ]);
    });

    it.each([UserStatus.Blocked, UserStatus.Deleting])(
      'the user became %s during the conversion → user_inactive, no row',
      async (status) => {
        await db.query('UPDATE users SET status = $1 WHERE id = $2', [
          status,
          userId,
        ]);

        expect(await recorder.record(attempt())).toBe('user_inactive');
        expect(await rows()).toEqual([]);
      },
    );

    it('waits for a deletion in progress, then writes nothing', async () => {
      const deletion = db.createQueryRunner();
      await deletion.connect();
      try {
        await deletion.startTransaction();
        await deletion.query(
          `UPDATE users SET status = 'deleting' WHERE id = $1`,
          [userId],
        );

        let settled = false;
        const recording = recorder.record(attempt()).finally(() => {
          settled = true;
        });
        // Long enough for an unlocked insert to finish: still pending = it waits on the row lock.
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(settled).toBe(false);

        await deletion.commitTransaction();
        expect(await recording).toBe('user_inactive');
        expect(await rows()).toEqual([]);
      } finally {
        if (deletion.isTransactionActive) await deletion.rollbackTransaction();
        await deletion.release();
      }
    });
  });

  describe('table constraints refuse contradictory rows', () => {
    const UNTIL = '2027-03-28T10:00:00Z';
    const PENDING = { storage_status: 'pending', stored_file_key: 'k' };
    const AVAILABLE = {
      storage_status: 'available',
      stored_file_key: 'k',
      stored_file_until: UNTIL,
    };
    const ERROR = {
      storage_status: 'error',
      stored_file_key: 'k',
      storage_error_code: 'storage_unavailable',
    };
    const valid = {
      status: 'success',
      input_size: 1,
      output_size: 1 as number | null,
      duration_ms: 1,
      error_code: null as string | null,
      completed_at: '2026-12-28T10:00:01Z',
      stored_file_key: null as string | null,
      storage_status: 'not_requested',
      stored_file_until: null as string | null,
      storage_error_code: null as string | null,
    };
    const insert = (over: Partial<typeof valid>) => {
      const row = { ...valid, ...over };
      return db.query(
        `INSERT INTO transformations (id, user_id, type, source_format, target_format, status,
           input_size, output_size, duration_ms, error_code, created_at, completed_at,
           stored_file_key, storage_status, stored_file_until, storage_error_code)
         VALUES ($1, $2, 'file', 'csv', 'json', $3, $4, $5, $6, $7, '2026-12-28T10:00:00Z', $8, $9, $10, $11, $12)`,
        [
          randomUUID(),
          userId,
          row.status,
          row.input_size,
          row.output_size,
          row.duration_ms,
          row.error_code,
          row.completed_at,
          row.stored_file_key,
          row.storage_status,
          row.stored_file_until,
          row.storage_error_code,
        ],
      );
    };

    it('the baseline row is accepted', async () => {
      await insert({});
      expect(await rows()).toHaveLength(1);
    });

    it.each([
      ['success without a size', { output_size: null }, 'outcome'],
      ['success with an error code', { error_code: 'timeout' }, 'outcome'],
      [
        'error without a code',
        { status: 'error', output_size: null },
        'outcome',
      ],
      [
        'error with a size',
        { status: 'error', error_code: 'timeout' },
        'outcome',
      ],
      [
        'a library message as the code',
        {
          status: 'error',
          output_size: null,
          error_code: 'Unexpected token } at 5',
        },
        'error_code',
      ],
      ['a negative input size', { input_size: -1 }, 'sizes'],
      [
        'finished before it started',
        { completed_at: '2026-12-28T09:59:59Z' },
        'completed',
      ],
      ['not_requested with a key', { stored_file_key: 'k' }, 'storage_fields'],
      [
        'pending without a key',
        { storage_status: 'pending' },
        'storage_fields',
      ],
      [
        'pending with an expiry',
        { ...PENDING, stored_file_until: UNTIL },
        'storage_fields',
      ],
      [
        'available without a key',
        { ...AVAILABLE, stored_file_key: null },
        'storage_fields',
      ],
      [
        'available without an expiry',
        { ...AVAILABLE, stored_file_until: null },
        'storage_fields',
      ],
      [
        'available with an error code',
        { ...AVAILABLE, storage_error_code: 'copy_lost' },
        'storage_fields',
      ],
      [
        'a storage error without a code',
        { ...ERROR, storage_error_code: null },
        'storage_fields',
      ],
      [
        'a storage message as the code',
        { ...ERROR, storage_error_code: 'Access Denied: bucket x' },
        'storage_error_code',
      ],
      [
        'a saved result of a failed conversion',
        {
          status: 'error',
          output_size: null,
          error_code: 'timeout',
          ...PENDING,
        },
        'storage_success',
      ],
    ])('%s', async (_name, over, constraint) => {
      await expect(insert(over)).rejects.toMatchObject({
        driverError: { constraint: `CHK_transformations_${constraint}` },
      });
    });

    it.each([
      ['pending', PENDING],
      ['available', AVAILABLE],
      ['error with a key', ERROR],
      ['error without one', { ...ERROR, stored_file_key: null }],
    ])('%s is accepted', async (_name, over) => {
      await insert(over);
      expect(await rows()).toHaveLength(1);
    });

    it('two rows cannot share a key', async () => {
      await insert(PENDING);
      await expect(insert(PENDING)).rejects.toMatchObject({
        driverError: { constraint: 'UQ_transformations_stored_file_key' },
      });
    });
  });
});
