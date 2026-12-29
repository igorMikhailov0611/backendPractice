import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { ConversionRunner } from '@/modules/transformations/engine/conversion-runner';
import { TransformationRecorder } from '@/modules/transformations/history/transformation-recorder';
import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

const TEMP_DIR = process.env.TRANSFORM_TEMP_DIR!;

/** Its own file: closing an app also closes the database connection that other tests would share. */
describe('shutdown during a conversion (e2e, step C4)', () => {
  jest.setTimeout(30_000);

  let app: NestFastifyApplication;
  let token: string;

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(app);
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    });
    const payload = {
      email: `shutdown-${randomUUID()}@example.com`,
      password: 'correct horse 42',
    };
    const post = (url: string) => app.inject({ method: 'POST', url, payload });
    const { id } = (await post('/auth/register')).json<{ id: string }>();
    token = (await post('/auth/login')).cookies.find(
      ({ name }) => name === 'access_token',
    )!.value;
    await seedRbac(app, id);
    await app.get(TransformationPermissionSeeder).run();
  });
  afterAll(() => rm(TEMP_DIR, { recursive: true, force: true }));

  it('is stopped, recorded while the database is still open, and cleaned up', async () => {
    const runner = app.get(ConversionRunner);
    const run = runner.run.bind(runner) as ConversionRunner['run'];
    const started = new Promise<void>((resolve) => {
      jest.spyOn(runner, 'run').mockImplementation((...args) => {
        resolve();
        return run(...args);
      });
    });
    const recorder = app.get(TransformationRecorder);
    const record = recorder.record.bind(
      recorder,
    ) as TransformationRecorder['record'];
    const recorded: unknown[] = [];
    jest.spyOn(recorder, 'record').mockImplementation(async (attempt) => {
      const result = await record(attempt);
      recorded.push([result, attempt.outcome]);
      return result;
    });

    const form = new FormData();
    form.append(
      'file',
      new Blob(['a,b\n1,2\n'], { type: 'text/csv' }),
      'a.csv',
    );
    form.append('targetFormat', 'json');
    const body = new Response(form);
    const answer = app.inject({
      method: 'POST',
      url: '/api/convert',
      cookies: { access_token: token },
      headers: { 'content-type': body.headers.get('content-type')! },
      payload: Buffer.from(await body.arrayBuffer()),
    });
    // `inject` sends only once somebody waits for the answer.
    const status = answer.then((res) => res.statusCode);
    await started;

    await app.close();

    expect(app.get(DataSource).isInitialized).toBe(false);
    expect(recorded).toEqual([
      ['recorded', { status: 'error', errorCode: 'engine_failed' }],
    ]);
    expect(await readdir(TEMP_DIR)).toEqual([]);
    expect(await status).toBe(503);
  });
});
