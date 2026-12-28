import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Logger } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { TempWorkspaces } from '@/core/temp/temp-workspace';
import { ConversionRunner } from '@/modules/transformations/engine/conversion-runner';
import { TransformationRecorder } from '@/modules/transformations/history/transformation-recorder';
import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

const TEMP_DIR = process.env.TRANSFORM_TEMP_DIR!;
const CSV = 'name,code\nAnn,001\n';

interface Upload {
  data?: string | Buffer;
  filename?: string;
  type?: string;
  fields?: Record<string, string>;
  fieldsFirst?: boolean;
}

function multipart({
  data = CSV,
  filename = 'people.csv',
  type = 'text/csv',
  fields = { targetFormat: 'json' },
  fieldsFirst = false,
}: Upload) {
  const boundary = `----e2e${randomUUID()}`;
  const file = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: ${type}\r\n\r\n`,
    ),
    Buffer.from(data as string),
    Buffer.from('\r\n'),
  ]);
  const text = Buffer.from(
    Object.entries(fields)
      .map(
        ([name, value]) =>
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      )
      .join(''),
  );
  return {
    payload: Buffer.concat([
      ...(fieldsFirst ? [text, file] : [file, text]),
      Buffer.from(`--${boundary}--\r\n`),
    ]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

/** `POST /api/convert` with real child processes (text doc 1.3, step B1). */
describe('POST /api/convert (e2e, step B1)', () => {
  // Each conversion starts a child that compiles TypeScript first: about a second.
  jest.setTimeout(30_000);

  let app: NestFastifyApplication;
  let db: DataSource;
  let user: { id: string; token: string };

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
  });
  afterAll(async () => {
    await app.close();
    await rm(TEMP_DIR, { recursive: true, force: true });
  });

  async function registerAndLogin() {
    const payload = {
      email: `convert-${randomUUID()}@example.com`,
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
    user = await registerAndLogin();
    await seedRbac(app, admin.id);
    await app.get(TransformationPermissionSeeder).run();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    // After EVERY test, whatever its outcome.
    expect(await readdir(TEMP_DIR)).toEqual([]);
  });

  const convert = (
    upload: Upload = {},
    options: { token?: string | null; headers?: Record<string, string> } = {},
  ) => {
    const { payload, headers } = multipart(upload);
    const token = options.token === undefined ? user.token : options.token;
    return app.inject({
      method: 'POST',
      url: '/api/convert',
      cookies: token ? { access_token: token } : {},
      payload,
      headers: { ...headers, ...options.headers },
    });
  };
  const history = () =>
    db.query<Record<string, unknown>[]>(
      `SELECT user_id, type, source_format, target_format, input_size::int, output_size::int,
              status, error_code
         FROM transformations`,
    );
  const errorCodes = async () => (await history()).map((r) => r.error_code);
  const codeOf = (res: { json: <T>() => T }) =>
    res.json<{ code: string }>().code;

  describe('success', () => {
    it('CSV → JSON: the file, its headers and one history row', async () => {
      const res = await convert();

      expect(res.statusCode).toBe(200);
      expect(res.body).toBe('[{"name":"Ann","code":"001"}]');
      expect(res.headers).toMatchObject({
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(res.rawPayload.length),
        'content-disposition': 'attachment; filename="converted.json"',
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
      });
      expect(await history()).toEqual([
        {
          user_id: user.id,
          type: 'file',
          source_format: 'csv',
          target_format: 'json',
          input_size: CSV.length,
          output_size: res.rawPayload.length,
          status: 'success',
          error_code: null,
        },
      ]);
    });

    it('JSON → CSV, with the fields before the file and save=false', async () => {
      const res = await convert({
        data: '[{"a":1,"b":"x"}]',
        filename: 'DATA.JSON',
        type: 'application/json',
        fields: { targetFormat: 'csv', save: 'false' },
        fieldsFirst: true,
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toBe('a,b\n1,x\n');
      expect(res.headers).toMatchObject({
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="converted.csv"',
      });
    });

    it.each<[string, Upload, string]>([
      [
        'CSV → YAML',
        { fields: { targetFormat: 'yaml' } },
        '- name: Ann\n  code: "001"\n',
      ],
      [
        'YAML → CSV, .yml',
        {
          data: '- a: 1\n  b: x\n',
          filename: 'data.yml',
          type: 'application/yaml',
          fields: { targetFormat: 'csv' },
        },
        'a,b\n1,x\n',
      ],
      [
        'YAML → JSON, .yaml',
        {
          data: 'a: [1, yes]\n',
          filename: 'data.yaml',
          type: 'text/x-yaml',
          fields: { targetFormat: 'json' },
        },
        '{"a":[1,"yes"]}',
      ],
      [
        'JSON → YAML',
        {
          data: '{"a":{"b":null}}',
          filename: 'data.json',
          type: 'application/json',
          fields: { targetFormat: 'yaml' },
        },
        'a:\n  b: null\n',
      ],
      [
        'CSV → XML',
        {
          data: 'a\n1\n',
          filename: 'd.csv',
          type: 'text/csv',
          fields: { targetFormat: 'xml' },
        },
        '<?xml version="1.0" encoding="UTF-8"?>\n<rows>\n<row><field name="a">1</field></row>\n</rows>\n',
      ],
      [
        'XML → CSV',
        {
          data: '<rows><row><field name="a">1</field></row></rows>',
          filename: 'd.xml',
          type: 'application/xml',
          fields: { targetFormat: 'csv' },
        },
        'a\n1\n',
      ],
      [
        'XML → JSON',
        {
          data: '<a x="1">t</a>',
          filename: 'd.xml',
          type: 'text/xml',
          fields: { targetFormat: 'json' },
        },
        '{"a":{"@x":"1","#text":"t"}}',
      ],
      [
        'JSON → XML',
        {
          data: '{"a":{"@x":1}}',
          filename: 'd.json',
          type: 'application/json',
          fields: { targetFormat: 'xml' },
        },
        '<?xml version="1.0" encoding="UTF-8"?>\n<a x="1"/>\n',
      ],
      [
        'XML → YAML',
        {
          data: '<a><b>1</b></a>',
          filename: 'd.xml',
          type: 'text/xml',
          fields: { targetFormat: 'yaml' },
        },
        'a:\n  b: "1"\n',
      ],
      [
        'YAML → XML',
        {
          data: 'a: {b: 1}\n',
          filename: 'd.yaml',
          type: 'application/yaml',
          fields: { targetFormat: 'xml' },
        },
        '<?xml version="1.0" encoding="UTF-8"?>\n<a><b>1</b></a>\n',
      ],
    ])('%s', async (_name, upload, expected) => {
      const res = await convert(upload);
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe(expected);
      const { targetFormat } = upload.fields!;
      expect(res.headers['content-disposition']).toBe(
        `attachment; filename="converted.${targetFormat}"`,
      );
      expect(await history()).toMatchObject([
        { target_format: targetFormat, status: 'success' },
      ]);
    });

    it('a generic declared type is fine: the content decides', async () => {
      const res = await convert({ type: 'application/octet-stream' });
      expect(res.statusCode).toBe(200);
    });

    it('logs sizes and formats, never the content, the file name or a path', async () => {
      const lines: string[] = [];
      for (const level of ['log', 'warn', 'error'] as const) {
        jest
          .spyOn(Logger.prototype, level)
          .mockImplementation((line: unknown) => void lines.push(String(line)));
      }
      await convert({ data: 'secretcol\nsecretval\n', filename: 'secret.csv' });
      await convert({ data: 'secretcol\n"secretval', filename: 'secret.csv' });

      const all = lines.join('\n');
      expect(all).toMatch(/transformation\.finished .*result=success/);
      expect(all).toMatch(/result=error errorCode=invalid_syntax/);
      expect(all).not.toContain('secret');
      expect(all).not.toContain(TEMP_DIR);
    });
  });

  describe('GET /api/convert/formats (step B4)', () => {
    const formats = (token?: string) =>
      app.inject({
        method: 'GET',
        url: '/api/convert/formats',
        cookies: token ? { access_token: token } : {},
      });

    it('exactly the list from the text doc 1.3.3', async () => {
      const res = await formats(user.token);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([
        { source: 'csv', target: ['json', 'xml', 'yaml'] },
        { source: 'json', target: ['csv', 'xml', 'yaml'] },
        { source: 'xml', target: ['csv', 'json', 'yaml'] },
        { source: 'yaml', target: ['csv', 'json', 'xml'] },
      ]);
    });

    it('no session → 401', async () => {
      const res = await formats();
      expect(res.statusCode).toBe(401);
      expect(codeOf(res)).toBe('invalid_session');
    });

    it('no permission → 403', async () => {
      await db.query('DELETE FROM user_roles WHERE user_id = $1', [user.id]);
      await db.query('UPDATE rbac_policy_state SET version = version + 1');
      const res = await formats(user.token);
      expect(res.statusCode).toBe(403);
      expect(codeOf(res)).toBe('permission_denied');
    });
  });

  describe('access is checked before the body is read', () => {
    it.each([
      ['no session → 401', 401, 'invalid_session'],
      ['no permission → 403', 403, 'permission_denied'],
      ['a foreign Origin → 403', 403, 'csrf_rejected'],
    ])('%s', async (_name, status, code) => {
      const create = jest.spyOn(app.get(TempWorkspaces), 'create');
      if (code === 'permission_denied') {
        await db.query('DELETE FROM user_roles WHERE user_id = $1', [user.id]);
        await db.query('UPDATE rbac_policy_state SET version = version + 1');
      }
      const res = await convert(
        {},
        {
          token: code === 'invalid_session' ? null : undefined,
          headers:
            code === 'csrf_rejected' ? { origin: 'https://evil.test' } : {},
        },
      );

      expect(res.statusCode).toBe(status);
      expect(codeOf(res)).toBe(code);
      expect(create).not.toHaveBeenCalled();
      expect(await history()).toEqual([]);
    });
  });

  describe('refused before a conversion starts: no history row', () => {
    it.each<[string, Upload]>([
      ['no targetFormat', { fields: {} }],
      [
        'save=true, not available yet',
        { fields: { targetFormat: 'json', save: 'true' } },
      ],
      ['save=yes', { fields: { targetFormat: 'json', save: 'yes' } }],
      ['an unknown field', { fields: { targetFormat: 'json', other: '1' } }],
      ['an empty file', { data: '' }],
    ])('%s → 400', async (_name, upload) => {
      const res = await convert(upload);
      expect(res.statusCode).toBe(400);
      expect(codeOf(res)).toBe('bad_request');
      expect(await history()).toEqual([]);
    });

    it.each<[string, Upload]>([
      ['an unknown extension', { filename: 'people.exe' }],
      ['no extension', { filename: 'people' }],
      ['a declared type of another format', { type: 'image/png' }],
      ['an unknown target', { fields: { targetFormat: 'exe' } }],
      ['the same format', { fields: { targetFormat: 'csv' } }],
    ])('%s → 415', async (_name, upload) => {
      const res = await convert(upload);
      expect(res.statusCode).toBe(415);
      expect(codeOf(res)).toBe('unsupported_media_type');
      expect(await history()).toEqual([]);
    });

    it('over the input limit of its format → 413', async () => {
      overrideConfig(app, { TRANSFORM_MAX_INPUT_BYTES_CSV: '10' });
      const res = await convert();
      expect(res.statusCode).toBe(413);
      expect(codeOf(res)).toBe('payload_too_large');
      expect(await history()).toEqual([]);
    });
  });

  describe('a failed conversion: an error body, no file, a history row with the safe code', () => {
    it('broken CSV → 400', async () => {
      const res = await convert({ data: 'a,b\n1,"private' });
      expect(res.statusCode).toBe(400);
      expect(codeOf(res)).toBe('bad_request');
      expect(res.body).not.toContain('private');
      expect(res.headers['content-disposition']).toBeUndefined();
      expect(await history()).toMatchObject([
        { status: 'error', output_size: null, error_code: 'invalid_syntax' },
      ]);
    });

    it('a custom YAML tag → 400', async () => {
      const res = await convert({
        data: 'a: !!js/function "x"',
        filename: 'data.yaml',
        type: 'application/yaml',
      });
      expect(res.statusCode).toBe(400);
      expect(await errorCodes()).toEqual(['unsafe_content']);
    });

    it('XXE: an external entity → 400, and no file content anywhere', async () => {
      const res = await convert({
        data: `<!DOCTYPE a [<!ENTITY x SYSTEM "file://${__filename}">]><a>&x;</a>`,
        filename: 'data.xml',
        type: 'application/xml',
      });
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toContain('import');
      expect(await errorCodes()).toEqual(['unsafe_content']);
    });

    it('a PDF named .csv → 415', async () => {
      const res = await convert({ data: '%PDF-1.7 ...' });
      expect(res.statusCode).toBe(415);
      expect(await errorCodes()).toEqual(['content_mismatch']);
    });

    it('a result over the output limit → 413', async () => {
      overrideConfig(app, { TRANSFORM_MAX_OUTPUT_BYTES: '10' });
      const res = await convert();
      expect(res.statusCode).toBe(413);
      expect(await errorCodes()).toEqual(['output_too_large']);
    });

    it('no time left → 504', async () => {
      overrideConfig(app, { TRANSFORM_TIMEOUT_MS: '1' });
      const res = await convert();
      expect(res.statusCode).toBe(504);
      expect(codeOf(res)).toBe('gateway_timeout');
      expect(await errorCodes()).toEqual(['timeout']);
    });

    it('no free slot and a full queue → 503', async () => {
      overrideConfig(app, {
        TRANSFORM_MAX_CONCURRENCY: '0',
        TRANSFORM_QUEUE_LIMIT: '0',
      });
      const res = await convert();
      expect(res.statusCode).toBe(503);
      expect(codeOf(res)).toBe('service_unavailable');
      expect(await errorCodes()).toEqual(['engine_busy']);
    });
  });

  describe('no history row, no result', () => {
    it('the history write fails → 503 without the file', async () => {
      jest
        .spyOn(app.get(TransformationRecorder), 'record')
        .mockRejectedValue(new Error('db down'));
      const res = await convert();
      expect(res.statusCode).toBe(503);
      expect(codeOf(res)).toBe('service_unavailable');
      expect(res.body).not.toContain('Ann');
    });

    it('the account was blocked during the conversion → 401 without the file', async () => {
      const runner = app.get(ConversionRunner);
      const run = runner.run.bind(runner) as ConversionRunner['run'];
      jest.spyOn(runner, 'run').mockImplementation(async (...args) => {
        const result = await run(...args);
        await db.query(`UPDATE users SET status = 'blocked' WHERE id = $1`, [
          user.id,
        ]);
        return result;
      });
      const res = await convert();
      expect(res.statusCode).toBe(401);
      expect(codeOf(res)).toBe('invalid_session');
      expect(await history()).toEqual([]);
    });
  });

  it('the client disconnects → the conversion is stopped and recorded', async () => {
    if (!app.getHttpServer().listening) await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    const runner = app.get(ConversionRunner);
    const run = runner.run.bind(runner) as ConversionRunner['run'];
    const { payload, headers } = multipart({});
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/api/convert',
      headers: {
        ...headers,
        cookie: `access_token=${user.token}`,
        'content-length': payload.length,
      },
    });
    req.on('error', () => undefined); // our own destroy
    jest.spyOn(runner, 'run').mockImplementation((...args) => {
      req.destroy();
      return run(...args);
    });
    req.end(payload);

    const until = Date.now() + 10_000;
    while ((await history()).length === 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(await errorCodes()).toEqual(['client_aborted']);
    // The row is committed just before the folder is deleted; afterEach checks the folder.
    while ((await readdir(TEMP_DIR)).length > 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  });
});
