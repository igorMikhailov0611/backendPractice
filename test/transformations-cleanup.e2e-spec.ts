import { randomUUID } from 'node:crypto';
import { readdir, rm, stat } from 'node:fs/promises';
import { type ClientRequest, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Readable } from 'node:stream';

import { Logger } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { TempWorkspaces } from '@/core/temp/temp-workspace';
import { AppLogger } from '@/core/logging/app-logger';
import { ConversionRunner } from '@/modules/transformations/engine/conversion-runner';
import { TransformationRecorder } from '@/modules/transformations/history/transformation-recorder';
import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

const TEMP_DIR = process.env.TRANSFORM_TEMP_DIR!;
const BOUNDARY = '----e2e-cleanup';

/** 0 while the file does not exist. */
const sizeOf = (path: string) =>
  stat(path).then(
    ({ size }) => size,
    () => 0,
  );

/** Waits for something that happens after the answer, or without one. */
async function until(what: string, done: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Step C4: whatever happens to a request, no temp file, open file or log line with its content stays
 * behind. Over a real port: `app.inject()` has no connection that could break.
 */
describe('conversions leave nothing behind (e2e, step C4)', () => {
  jest.setTimeout(30_000);

  let app: NestFastifyApplication;
  let db: DataSource;
  let runner: ConversionRunner;
  let realChild: unknown;
  let port: number;
  let token: string;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
    runner = app.get(ConversionRunner);
    realChild = Reflect.get(runner, 'childPath');
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
  });
  afterAll(async () => {
    await app.close();
    await rm(TEMP_DIR, { recursive: true, force: true });
  });

  async function registerAndLogin() {
    const payload = {
      email: `cleanup-${randomUUID()}@example.com`,
      password: 'correct horse 42',
    };
    const reg = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload,
    });
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload,
    });
    return {
      id: reg.json<{ id: string }>().id,
      token: login.cookies.find((c) => c.name === 'access_token')!.value,
    };
  }

  beforeEach(async () => {
    await resetDatabase(app);
    overrideConfig(app, {
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
      LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
    });
    const admin = await registerAndLogin();
    ({ token } = await registerAndLogin());
    await seedRbac(app, admin.id);
    await app.get(TransformationPermissionSeeder).run();
  });
  afterEach(() => jest.restoreAllMocks());

  const jobs = () => readdir(TEMP_DIR);
  const tempIsEmpty = () =>
    until('the temp folder to be empty', async () => !(await jobs()).length);
  const errorCodes = async () =>
    (
      await db.query<{ error_code: string | null }[]>(
        'SELECT error_code FROM transformations',
      )
    ).map((row) => row.error_code);

  const FILE_HEAD =
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="secret-name.csv"\r\n` +
    'Content-Type: text/csv\r\n\r\n';
  const TAIL =
    `\r\n--${BOUNDARY}\r\nContent-Disposition: form-data; name="targetFormat"\r\n\r\njson\r\n` +
    `--${BOUNDARY}--\r\n`;

  /** A request that is still open: the test decides what is sent and when it breaks. */
  function open(contentLength: number): {
    req: ClientRequest;
    status: Promise<number>;
  } {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/api/convert',
      headers: {
        'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
        'content-length': contentLength,
        cookie: `access_token=${token}`,
      },
    });
    const status = new Promise<number>((resolve) => {
      req.on('response', (res) => {
        // Not read unless a test does: a client that stops reading is one of the cases.
        resolve(res.statusCode!);
      });
      req.on('error', () => resolve(0)); // broken by us
    });
    return { req, status };
  }
  function send(csv = 'a,b\n1,2\n') {
    const body = FILE_HEAD + csv + TAIL;
    const opened = open(Buffer.byteLength(body));
    opened.req.end(body);
    return opened;
  }

  describe('the connection breaks', () => {
    it('during the upload: the half file is deleted, nothing is recorded', async () => {
      const { req } = open(1_000_000);
      req.write(`${FILE_HEAD}a,b\n1,2\n`);
      await until('the upload to reach the disk', async () => {
        const [job] = await jobs();
        return !!job && (await sizeOf(join(TEMP_DIR, job, 'input'))) > 0;
      });

      req.destroy();

      await tempIsEmpty();
      expect(await errorCodes()).toEqual([]);
    });

    /** The stream of the finished file, as the service opened it. */
    function watchOutput(): () => Readable | undefined {
      const temp = app.get(TempWorkspaces);
      const create = temp.create.bind(temp) as TempWorkspaces['create'];
      let stream: Readable | undefined;
      jest.spyOn(temp, 'create').mockImplementation(async () => {
        const workspace = await create();
        return {
          ...workspace,
          openOutput: async () => (stream = await workspace.openOutput()),
        };
      });
      return () => stream;
    }

    it('after the result is recorded, before it is sent: the open file is closed', async () => {
      const output = watchOutput();
      const errors = jest.spyOn(Logger.prototype, 'error');
      const recorder = app.get(TransformationRecorder);
      const record = recorder.record.bind(
        recorder,
      ) as TransformationRecorder['record'];
      const { req } = send();
      jest.spyOn(recorder, 'record').mockImplementation(async (attempt) => {
        const result = await record(attempt);
        req.destroy();
        // Long enough for the server to notice.
        await new Promise((resolve) => setTimeout(resolve, 200));
        return result;
      });

      await until('the file to be opened', () => !!output());
      await until('the file to be closed', () => output()!.closed);
      await tempIsEmpty();
      // A client leaving is normal: no error line, and no library stack trace.
      expect(errors).not.toHaveBeenCalled();
    });

    it('during the download: the open file is closed', async () => {
      const output = watchOutput();
      // Far more than the socket buffers hold, so most of it is still unsent.
      const { req, status } = send(
        `a\n${'x'.repeat(99).concat('\n').repeat(80_000)}`,
      );
      expect(await status).toBe(200);
      expect(output()!.closed).toBe(false);

      req.destroy();

      await until('the file to be closed', () => output()!.closed);
      await tempIsEmpty();
    });
  });

  describe('a conversion is stopped with half a result on disk', () => {
    /** Every job gets a converter that writes a little and then blocks its process for ever. */
    beforeEach(() => {
      Object.assign(runner, {
        childPath: join(
          __dirname,
          '../src/modules/transformations/engine/fake-child.ts',
        ),
      });
      const run = runner.run.bind(runner) as ConversionRunner['run'];
      jest
        .spyOn(runner, 'run')
        .mockImplementation((job, signal) =>
          run({ ...job, source: 'stall' }, signal),
        );
    });
    afterEach(() => Object.assign(runner, { childPath: realChild }));

    const halfWritten = () =>
      until('half a result', async () => {
        const [job] = await jobs();
        return !!job && (await sizeOf(join(TEMP_DIR, job, 'output'))) > 0;
      });

    it('the deadline → 504', async () => {
      overrideConfig(app, { TRANSFORM_TIMEOUT_MS: '4000' });
      const { status } = send();
      await halfWritten();
      expect(await status).toBe(504);
      await tempIsEmpty();
      expect(await errorCodes()).toEqual(['timeout']);
    });

    it('the client disconnects', async () => {
      const { req } = send();
      await halfWritten();
      req.destroy();
      await tempIsEmpty();
      expect(await errorCodes()).toEqual(['client_aborted']);
    });
  });

  it('a stalled upload is cut off in the end: the server has a request timeout', () => {
    // 0 = wait for ever, which is what Fastify sets when nobody asks for a limit.
    const { requestTimeout } = app.getHttpServer() as {
      requestTimeout: number;
    };
    expect(requestTimeout).toBe(300_000);
  });

  it('nothing the process prints contains the content, the file name, a path or the token', async () => {
    // The real logger and the real output, not a spy on Logger: this also catches what libraries print.
    app.useLogger(new AppLogger());
    let printed = '';
    for (const stream of [process.stdout, process.stderr]) {
      jest.spyOn(stream, 'write').mockImplementation((chunk) => {
        printed += String(chunk);
        return true;
      });
    }
    try {
      await send('secret-column\nsecret-value\n').status;
      await send('secret-column\n"secret-value').status;
      jest
        .spyOn(app.get(TransformationRecorder), 'record')
        .mockRejectedValueOnce(new Error('INSERT … secret-value'));
      await send('secret-column\nsecret-value\n').status;
      await tempIsEmpty();
    } finally {
      jest.restoreAllMocks();
      app.useLogger(false);
    }

    expect(printed).toContain('result=success');
    expect(printed).toContain('errorCode=invalid_syntax');
    expect(printed).toContain('transformation.history_failed');
    for (const secret of ['secret', TEMP_DIR, 'job-', token]) {
      expect(printed).not.toContain(secret);
    }
  });
});
