import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { type IncomingMessage, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import multipart from '@fastify/multipart';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import Fastify, { type FastifyInstance } from 'fastify';

import { ApiException } from './api-exception';
import { registerMultipart } from './multipart';
import { type DeclaredFile, readUpload } from './multipart-upload';

const MAX_BYTES = 100_000;
const MAX_FIELD = 64;

type Outcome =
  | { ok: true; size: number; fields: Record<string, string>; file: string }
  | { ok: false; status: number; code: string }
  | { ok: false; unexpected: string };

/**
 * A real Fastify server and real sockets, with the app's own multipart registration: fake parts could
 * not show a hang, a disconnect or a limit that never fires.
 */
describe('readUpload', () => {
  let server: FastifyInstance;
  let port: number;
  let directory: string;
  let destination: string;
  let declared: DeclaredFile[];
  let requests: IncomingMessage[];
  /** Resolves with what readUpload did, also when the client is gone and no response arrives. */
  let settled: Promise<Outcome>;
  let settle: (outcome: Outcome) => void;

  beforeAll(async () => {
    server = Fastify();
    await registerMultipart({
      register: (plugin: typeof multipart, options: object) =>
        server.register(plugin, options),
    } as unknown as NestFastifyApplication);

    server.post('/', async (request, reply) => {
      requests.push(request.raw);
      let outcome: Outcome;
      try {
        const upload = await readUpload(request, {
          fileField: 'file',
          textFields: ['targetFormat', 'save'],
          maxFieldBytes: MAX_FIELD,
          destination,
          accept: (file) => {
            declared.push(file);
            if (file.extension === 'exe') {
              throw new ApiException(415, 'unsupported_media_type', 'no');
            }
            return { maxBytes: MAX_BYTES, file: file.extension };
          },
        });
        outcome = { ok: true, ...upload };
      } catch (error) {
        outcome =
          error instanceof ApiException
            ? { ok: false, status: error.getStatus(), code: error.code }
            : { ok: false, unexpected: String(error) };
      }
      settle(outcome);
      return reply.send(outcome);
    });
    await server.listen({ port: 0, host: '127.0.0.1' });
    port = (server.server.address() as AddressInfo).port;
  });
  afterAll(() => server.close());

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'multipart-upload-spec-'));
    destination = join(directory, 'input');
    declared = [];
    requests = [];
    settled = new Promise((resolve) => (settle = resolve));
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  const send = async (form: FormData): Promise<Outcome> => {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      body: form,
    });
    return (await response.json()) as Outcome;
  };
  const form = (
    ...parts: [name: string, value: string | Blob, fileName?: string][]
  ) => {
    const data = new FormData();
    for (const [name, value, fileName] of parts) {
      if (typeof value === 'string') data.append(name, value);
      else data.append(name, value, fileName);
    }
    return data;
  };
  const csv = new Blob(['a,b\n1,2\n'], { type: 'text/csv' });
  const bad = { ok: false, status: 400, code: 'bad_request' };

  describe('accepted', () => {
    it.each([
      [
        'fields before the file',
        form(
          ['targetFormat', 'json'],
          ['save', 'false'],
          ['file', csv, 'x.csv'],
        ),
      ],
      [
        'fields after the file',
        form(
          ['file', csv, 'x.csv'],
          ['targetFormat', 'json'],
          ['save', 'false'],
        ),
      ],
    ])('%s', async (_name, data) => {
      expect(await send(data)).toEqual({
        ok: true,
        file: 'csv',
        size: 8,
        fields: { targetFormat: 'json', save: 'false' },
      });
      expect(await readFile(destination, 'utf8')).toBe('a,b\n1,2\n');
      expect((await stat(destination)).mode & 0o777).toBe(0o600);
    });

    it('a file of exactly the limit', async () => {
      const blob = new Blob([Buffer.alloc(MAX_BYTES)]);
      expect(await send(form(['file', blob, 'x.csv']))).toMatchObject({
        ok: true,
        size: MAX_BYTES,
      });
    });

    it('declares the lower-case extension and type; a path in the name is ignored', async () => {
      const blob = new Blob(['x'], { type: 'Text/CSV' });
      await send(form(['file', blob, '../../etc/People.CSV']));
      expect(declared).toEqual([{ extension: 'csv', mimeType: 'text/csv' }]);
    });
  });

  describe('refused', () => {
    it.each([
      ['no file', form(['targetFormat', 'json'])],
      ['an empty file', form(['file', new Blob([]), 'x.csv'])],
      ['two files', form(['file', csv, 'x.csv'], ['file', csv, 'y.csv'])],
      ['a file in another field', form(['photo', csv, 'x.csv'])],
      ['a file where text belongs', form(['save', csv, 'x.csv'])],
      ['an unknown field', form(['file', csv, 'x.csv'], ['extra', '1'])],
      [
        'an unknown field before the file',
        form(['extra', '1'], ['file', csv, 'x.csv']),
      ],
      [
        'a repeated field',
        form(['save', 'true'], ['save', 'false'], ['file', csv, 'x.csv']),
      ],
      [
        'an oversized field',
        form(['save', 'x'.repeat(MAX_FIELD + 1)], ['file', csv, 'x.csv']),
      ],
      [
        'a field named like an Object method',
        form(['constructor', '1'], ['file', csv, 'x.csv']),
      ],
    ])('%s → 400', async (_name, data) => {
      expect(await send(data)).toEqual(bad);
    });

    it('a field sent as application/json → 400 (the plugin would drop repeated keys)', async () => {
      const body = [
        '--b',
        'Content-Disposition: form-data; name="save"',
        'Content-Type: application/json',
        '',
        '{"a":1,"a":2}',
        '--b--',
        '',
      ].join('\r\n');
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=b' },
        body,
      });
      expect(await response.json()).toEqual(bad);
    });

    it('a body cut before the closing boundary → 400', async () => {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=b' },
        body: '--b\r\nContent-Disposition: form-data; name="file"; filename="x.csv"\r\n\r\na,b',
      });
      expect(await response.json()).toEqual(bad);
    });

    it('not multipart → 415', async () => {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(await response.json()).toMatchObject({ status: 415 });
    });

    it('one byte over the limit → 413', async () => {
      const blob = new Blob([Buffer.alloc(MAX_BYTES + 1)]);
      expect(await send(form(['file', blob, 'x.csv']))).toEqual({
        ok: false,
        status: 413,
        code: 'payload_too_large',
      });
    });

    it('far over the limit → 413 mid-stream: never more than the limit on disk', async () => {
      const blob = new Blob([Buffer.alloc(20 * 1024 * 1024)]);
      expect(await send(form(['file', blob, 'x.csv']))).toMatchObject({
        status: 413,
      });
      expect((await stat(destination)).size).toBeLessThanOrEqual(MAX_BYTES);
    });

    it('refused by accept() → its own error, nothing stored, even for a large file', async () => {
      const blob = new Blob([Buffer.alloc(20 * 1024 * 1024)]);
      expect(await send(form(['file', blob, 'x.exe']))).toMatchObject({
        status: 415,
      });
      await expect(access(destination)).rejects.toThrow();
    });

    it('the disk refuses the write → 503', async () => {
      await rm(directory, { recursive: true });
      expect(await send(form(['file', csv, 'x.csv']))).toEqual({
        ok: false,
        status: 503,
        code: 'service_unavailable',
      });
    });
  });

  it.each([
    ['413', 'x.csv'],
    ['415', 'x.exe'],
  ])(
    'a large upload refused with %s leaves no connection stuck half-read',
    async (_status, name) => {
      await send(
        form(['file', new Blob([Buffer.alloc(20 * 1024 * 1024)]), name]),
      );

      // Read to the end, or closed by the client (fetch does that after an early answer): both free it.
      const busy = () =>
        requests.filter((raw) => !raw.readableEnded && !raw.socket.destroyed)
          .length;
      for (let i = 0; i < 200 && busy() > 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(busy()).toBe(0);
    },
  );

  it('the client disconnects mid-file → it settles (no hang), so the caller can clean up', async () => {
    const client = httpRequest({
      port,
      host: '127.0.0.1',
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=b' },
    });
    client.on('error', () => undefined);
    client.write(
      '--b\r\nContent-Disposition: form-data; name="file"; filename="x.csv"\r\n\r\na,b\n1,2\n',
    );
    // Disconnect only once the server is storing the file.
    while (declared.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    client.destroy();

    expect(await settled).toMatchObject({ ok: false, status: 400 });
  });
});
