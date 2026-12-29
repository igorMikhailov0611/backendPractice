import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';

import { Logger } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import sharp from 'sharp';
import { DataSource } from 'typeorm';

import { TempWorkspaces } from '@/core/temp/temp-workspace';
import { TransformationPermissionSeeder } from '@/modules/transformations/permissions/transformation-permission-seeder.service';
import {
  jpegOf,
  jpegWithGps,
  pngBomb,
  pngOf,
  SVG,
} from '@/modules/users/photo/photo-fixtures';

import { createE2eApp, overrideConfig, resetDatabase } from './e2e/app';
import { seedRbac } from './e2e/rbac';

const TEMP_DIR = process.env.TRANSFORM_TEMP_DIR!;

interface Upload {
  data: Buffer;
  filename?: string;
  type?: string;
  fields?: Record<string, string>;
}

/** `POST /api/images/convert` with real child processes (image doc 1.3, steps C1–C3). */
describe('/api/images/convert (e2e)', () => {
  jest.setTimeout(30_000);

  let app: NestFastifyApplication;
  let db: DataSource;
  let user: { id: string; token: string };
  let png: Buffer;

  beforeAll(async () => {
    app = await createE2eApp();
    db = app.get(DataSource);
    png = await pngOf(30, 20);
  });
  afterAll(async () => {
    await app.close();
    await rm(TEMP_DIR, { recursive: true, force: true });
  });

  async function registerAndLogin() {
    const payload = {
      email: `images-${randomUUID()}@example.com`,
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
    expect(await readdir(TEMP_DIR)).toEqual([]);
  });

  async function convert(
    {
      data,
      filename = 'photo.png',
      type = 'image/png',
      fields = { targetFormat: 'jpeg' },
    }: Upload,
    token: string | null = user.token,
  ) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(data)], { type }), filename);
    for (const [name, value] of Object.entries(fields)) {
      form.append(name, value);
    }
    // `Response` encodes the form and picks the boundary.
    const body = new Response(form);
    return app.inject({
      method: 'POST',
      url: '/api/images/convert',
      cookies: token ? { access_token: token } : {},
      payload: Buffer.from(await body.arrayBuffer()),
      headers: { 'content-type': body.headers.get('content-type')! },
    });
  }
  const history = () =>
    db.query<Record<string, unknown>[]>(
      `SELECT user_id, type, source_format, target_format, input_size::int, output_size::int,
              status, error_code
         FROM transformations`,
    );
  const codeOf = (res: { json: <T>() => T }) =>
    res.json<{ code: string }>().code;
  const revokeRoles = async () => {
    await db.query('DELETE FROM user_roles WHERE user_id = $1', [user.id]);
    await db.query('UPDATE rbac_policy_state SET version = version + 1');
  };

  it('PNG → JPEG: the image, its headers and one history row', async () => {
    const res = await convert({ data: png });

    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({
      'content-type': 'image/jpeg',
      'content-length': String(res.rawPayload.length),
      'content-disposition': 'attachment; filename="converted.jpeg"',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    });
    expect(await sharp(res.rawPayload).metadata()).toMatchObject({
      format: 'jpeg',
      width: 30,
      height: 20,
    });
    expect(await history()).toEqual([
      {
        user_id: user.id,
        type: 'image',
        source_format: 'png',
        target_format: 'jpeg',
        input_size: png.length,
        output_size: res.rawPayload.length,
        status: 'success',
        error_code: null,
      },
    ]);
  });

  it('JPEG → PNG, .JPG: no GPS or owner in the result', async () => {
    const res = await convert({
      data: await jpegWithGps(),
      filename: 'IMG_1.JPG',
      type: 'image/jpeg',
      fields: { targetFormat: 'png', options: '{}', save: 'false' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({
      'content-type': 'image/png',
      'content-disposition': 'attachment; filename="converted.png"',
    });
    const meta = await sharp(res.rawPayload).metadata();
    expect(meta.format).toBe('png');
    expect(meta.exif).toBeUndefined();
  });

  it('options reach the converter: a transparent PNG gets the background', async () => {
    const data = await sharp({
      create: {
        width: 8,
        height: 8,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .png()
      .toBuffer();
    const res = await convert({
      data,
      fields: {
        targetFormat: 'jpeg',
        options: '{"quality":100,"background":"#ff0000"}',
      },
    });

    expect(res.statusCode).toBe(200);
    const [r, g, b] = await sharp(res.rawPayload).raw().toBuffer();
    expect(r).toBeGreaterThan(250);
    expect(g).toBeLessThan(5);
    expect(b).toBeLessThan(5);
  });

  it('logs the final dimensions, never the file name', async () => {
    const lines: string[] = [];
    jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((line: unknown) => void lines.push(String(line)));
    await convert({ data: png, filename: 'secret.png' });

    const all = lines.join('\n');
    expect(all).toMatch(
      /transformation\.finished .*width=30 height=20 result=success/,
    );
    expect(all).not.toContain('secret');
  });

  describe('refused before a conversion starts: no history row', () => {
    it.each<[string, Record<string, string>]>([
      ['no targetFormat', {}],
      ['save=1', { targetFormat: 'jpeg', save: '1' }],
      ['options are not JSON', { targetFormat: 'jpeg', options: 'quality=5' }],
      ['an unknown option', { targetFormat: 'jpeg', options: '{"blur":1}' }],
      [
        'options over 1 KiB',
        { targetFormat: 'jpeg', options: `{}${' '.repeat(1024)}` },
      ],
      ['an unknown field', { targetFormat: 'jpeg', other: '1' }],
    ])('%s → 400', async (_name, fields) => {
      const res = await convert({ data: png, fields });
      expect(res.statusCode).toBe(400);
      expect(codeOf(res)).toBe('bad_request');
      expect(await history()).toEqual([]);
    });

    it('quality for a PNG result → 400', async () => {
      const res = await convert({
        data: await jpegOf(8, 8),
        filename: 'a.jpeg',
        type: 'image/jpeg',
        fields: { targetFormat: 'png', options: '{"quality":85}' },
      });
      expect(res.statusCode).toBe(400);
      expect(await history()).toEqual([]);
    });

    it.each<[string, Partial<Upload>]>([
      ['raster → SVG', { fields: { targetFormat: 'svg' } }],
      ['PNG → PNG', { fields: { targetFormat: 'png' } }],
      ['a text target', { fields: { targetFormat: 'json' } }],
      ['another declared type', { type: 'image/jpeg' }],
      ['a text file', { filename: 'a.csv', type: 'text/csv' }],
    ])('%s → 415', async (_name, upload) => {
      const res = await convert({ data: png, ...upload });
      expect(res.statusCode).toBe(415);
      expect(codeOf(res)).toBe('unsupported_media_type');
      expect(await history()).toEqual([]);
    });

    it('over the input limit of its format → 413', async () => {
      overrideConfig(app, { TRANSFORM_MAX_INPUT_BYTES_PNG: '10' });
      const res = await convert({ data: png });
      expect(res.statusCode).toBe(413);
      expect(await history()).toEqual([]);
    });
  });

  it.each<[string, number, string, () => Buffer]>([
    ['a damaged PNG', 400, 'invalid_image', () => png.subarray(0, 60)],
    ['a decompression bomb', 400, 'invalid_dimensions', () => pngBomb()],
    ['an SVG named .png', 415, 'content_mismatch', () => SVG],
  ])('%s → %i, recorded as %s', async (_name, status, errorCode, make) => {
    const res = await convert({ data: make() });
    expect(res.statusCode).toBe(status);
    expect(res.headers['content-disposition']).toBeUndefined();
    expect(await history()).toMatchObject([
      { type: 'image', status: 'error', error_code: errorCode },
    ]);
  });

  describe('SVG (step C3)', () => {
    const NS = 'xmlns="http://www.w3.org/2000/svg"';
    const convertSvg = (
      svg: string | Buffer,
      targetFormat: string,
      options?: object,
    ) =>
      convert({
        data: Buffer.from(svg as string),
        filename: 'logo.svg',
        type: 'image/svg+xml',
        fields: {
          targetFormat,
          ...(options && { options: JSON.stringify(options) }),
        },
      });
    const LOGO = `<svg ${NS} width="30" height="20"><circle cx="15" cy="10" r="9"/></svg>`;

    it.each(['png', 'jpeg'])('SVG → %s, recorded', async (target) => {
      const res = await convertSvg(LOGO, target);
      expect(res.statusCode).toBe(200);
      expect(res.headers).toMatchObject({
        'content-type': `image/${target}`,
        'content-disposition': `attachment; filename="converted.${target}"`,
        'x-content-type-options': 'nosniff',
      });
      expect(await sharp(res.rawPayload).metadata()).toMatchObject({
        format: target,
        width: 30,
        height: 20,
      });
      expect(await history()).toMatchObject([
        {
          type: 'image',
          source_format: 'svg',
          target_format: target,
          status: 'success',
          output_size: res.rawPayload.length,
        },
      ]);
    });

    it.each<[string, string, object | undefined, number, number]>([
      ['its own size', 'width="30" height="20"', undefined, 30, 20],
      ['its viewBox', 'viewBox="0 0 30 20"', undefined, 30, 20],
      ['no size', '', undefined, 1024, 1024],
      ['width only', 'viewBox="0 0 30 20"', { width: 60 }, 60, 40],
      ['height only', 'viewBox="0 0 30 20"', { height: 60 }, 90, 60],
      ['both', 'viewBox="0 0 30 20"', { width: 50, height: 70 }, 50, 70],
    ])('size: %s', async (_name, attributes, options, width, height) => {
      const res = await convertSvg(
        `<svg ${NS} ${attributes}/>`,
        'png',
        options,
      );
      expect(res.statusCode).toBe(200);
      expect(await sharp(res.rawPayload).metadata()).toMatchObject({
        width,
        height,
      });
    });

    it('text is drawn, although the child has an empty environment', async () => {
      const res = await convertSvg(
        `<svg ${NS} width="100" height="40"><text x="5" y="30" font-size="30">Hi</text></svg>`,
        'jpeg',
      );
      const { channels } = await sharp(res.rawPayload).stats();
      expect(channels[0].min).toBeLessThan(50);
    });

    it.each<[string, number, string, string | Buffer]>([
      ['a script', 400, 'unsafe_content', SVG],
      [
        'an external image',
        400,
        'unsafe_content',
        `<svg ${NS}><image href="http://127.0.0.1:1/a.png"/></svg>`,
      ],
      [
        'XXE',
        400,
        'unsafe_content',
        `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg ${NS}><text>&x;</text></svg>`,
      ],
      [
        'a huge canvas',
        400,
        'invalid_dimensions',
        `<svg ${NS} width="1e9" height="1e9"/>`,
      ],
      ['broken XML', 400, 'invalid_syntax', `<svg ${NS}><g></svg>`],
      ['another XML document', 415, 'content_mismatch', '<html/>'],
    ])('%s → %i, recorded as %s', async (_name, status, errorCode, svg) => {
      const res = await convertSvg(svg, 'png');
      expect(res.statusCode).toBe(status);
      expect(await history()).toMatchObject([
        { source_format: 'svg', status: 'error', error_code: errorCode },
      ]);
    });

    it('a file that crashes the renderer costs one child, not the API', async () => {
      const res = await convertSvg(
        `<svg ${NS} width="100" height="100"><filter id="f" x="-1e6" y="-1e6" width="1e9" height="1e9"><feGaussianBlur stdDeviation="1e6"/></filter><rect width="50" height="50" filter="url(#f)"/></svg>`,
        'png',
      );
      expect(res.statusCode).toBe(503);
      expect(await history()).toMatchObject([{ error_code: 'engine_failed' }]);
      expect((await convertSvg(LOGO, 'png')).statusCode).toBe(200);
    });

    it('width over 4096 → 400, SVG → SVG → 415: no history row', async () => {
      expect((await convertSvg(LOGO, 'png', { width: 4097 })).statusCode).toBe(
        400,
      );
      expect((await convertSvg(LOGO, 'svg')).statusCode).toBe(415);
      expect(await history()).toEqual([]);
    });

    it('over the SVG input limit → 413', async () => {
      overrideConfig(app, { TRANSFORM_MAX_INPUT_BYTES_SVG: '10' });
      expect((await convertSvg(LOGO, 'png')).statusCode).toBe(413);
    });
  });

  it('the text endpoint still refuses "options" and images', async () => {
    const send = async (fields: Record<string, string>, name: string) => {
      const form = new FormData();
      const type = name.endsWith('.csv') ? 'text/csv' : 'image/png';
      form.append('file', new Blob(['a\n1\n'], { type }), name);
      for (const [key, value] of Object.entries(fields)) {
        form.append(key, value);
      }
      const body = new Response(form);
      return app.inject({
        method: 'POST',
        url: '/api/convert',
        cookies: { access_token: user.token },
        payload: Buffer.from(await body.arrayBuffer()),
        headers: { 'content-type': body.headers.get('content-type')! },
      });
    };
    const withOptions = { targetFormat: 'json', options: '{}' };
    expect((await send(withOptions, 'a.csv')).statusCode).toBe(400);
    expect((await send({ targetFormat: 'jpeg' }, 'a.png')).statusCode).toBe(
      415,
    );
  });

  describe('access', () => {
    it.each([
      ['no session', 401, 'invalid_session'],
      ['no permission', 403, 'permission_denied'],
    ])('%s → %i, before the body is read', async (_name, status, code) => {
      const create = jest.spyOn(app.get(TempWorkspaces), 'create');
      if (status === 403) await revokeRoles();
      const res = await convert(
        { data: png },
        status === 401 ? null : user.token,
      );
      expect(res.statusCode).toBe(status);
      expect(codeOf(res)).toBe(code);
      expect(create).not.toHaveBeenCalled();
    });
  });

  describe('GET /formats', () => {
    const formats = (token?: string) =>
      app.inject({
        method: 'GET',
        url: '/api/images/convert/formats',
        cookies: token ? { access_token: token } : {},
      });

    it('exactly the list of the image doc', async () => {
      const res = await formats(user.token);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([
        { source: 'png', target: ['jpeg'] },
        { source: 'jpeg', target: ['png'] },
        { source: 'svg', target: ['png', 'jpeg'] },
      ]);
    });

    it('no session → 401, no permission → 403', async () => {
      expect((await formats()).statusCode).toBe(401);
      await revokeRoles();
      expect((await formats(user.token)).statusCode).toBe(403);
    });
  });
});
