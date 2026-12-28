import type { IncomingMessage } from 'node:http';

import multipart from '@fastify/multipart';
import Fastify, { type FastifyRequest } from 'fastify';

import { ApiException } from '@/core/http/api-exception';

import { readPhotoUpload } from './photo-upload';

type FakePart = {
  type: 'file' | 'field';
  fieldname: string;
  mimetype?: string;
  toBuffer?: () => Promise<Buffer>;
};

/** A request whose `parts()` yields the given parts, or throws `error` while iterating. */
const requestWith = (
  parts: FakePart[],
  options: { multipart?: boolean; error?: Error } = {},
) =>
  ({
    isMultipart: () => options.multipart ?? true,
    raw: { unpipe: jest.fn(), resume: jest.fn() },
    parts: async function* () {
      for (const part of parts) yield await Promise.resolve(part);
      if (options.error) throw options.error;
    },
  }) as unknown as FastifyRequest;

const file = (bytes = Buffer.from('img'), fieldname = 'file'): FakePart => ({
  type: 'file',
  fieldname,
  mimetype: 'image/png',
  toBuffer: () => Promise.resolve(bytes),
});

const outcome = (request: FastifyRequest) =>
  readPhotoUpload(request).then(
    (upload) => upload,
    (e: unknown) => (e instanceof ApiException ? e.getStatus() : e),
  );

describe('readPhotoUpload', () => {
  it('exactly one `file` part → its bytes and declared type', async () => {
    expect(await outcome(requestWith([file()]))).toEqual({
      bytes: Buffer.from('img'),
      declaredMime: 'image/png',
    });
  });

  it('not multipart → 415', async () => {
    expect(await outcome(requestWith([], { multipart: false }))).toBe(415);
  });

  it('no parts → 400', async () => {
    expect(await outcome(requestWith([]))).toBe(400);
  });

  it.each([
    ['a text field', [{ type: 'field', fieldname: 'file' } as FakePart]],
    ['another field name', [file(undefined, 'photo')]],
    ['two files', [file(), file()]],
  ])('%s → 400', async (_, parts) => {
    expect(await outcome(requestWith(parts))).toBe(400);
  });

  it('the file passes 5 MiB (FST_REQ_FILE_TOO_LARGE) → 413', async () => {
    const tooLarge: FakePart = {
      ...file(),
      toBuffer: () =>
        Promise.reject(
          Object.assign(new Error('big'), { code: 'FST_REQ_FILE_TOO_LARGE' }),
        ),
    };

    expect(await outcome(requestWith([tooLarge]))).toBe(413);
  });

  it.each(['FST_PARTS_LIMIT', 'FST_FIELDS_LIMIT', undefined])(
    'a parser error %p while iterating → 400',
    async (code) => {
      expect(
        await outcome(
          requestWith([file()], {
            error: Object.assign(new Error('x'), { code }),
          }),
        ),
      ).toBe(400);
    },
  );

  it('a large file under the wrong field name → 400, and its connection is not left half-read', async () => {
    const server = Fastify();
    await server.register(multipart);
    let raw: IncomingMessage | undefined;
    server.post('/', async (request) => {
      raw = request.raw;
      return { outcome: await outcome(request) };
    });
    try {
      const address = await server.listen({ port: 0, host: '127.0.0.1' });
      const form = new FormData();
      form.append('photo', new Blob([Buffer.alloc(4 * 1024 * 1024)]), 'a.png');

      const response = await fetch(address, { method: 'POST', body: form });

      expect(await response.json()).toEqual({ outcome: 400 });
      const stuck = () => !raw!.readableEnded && !raw!.socket.destroyed;
      for (let i = 0; i < 200 && stuck(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(stuck()).toBe(false);
    } finally {
      server.server.closeAllConnections();
      await server.close();
    }
  });
});
