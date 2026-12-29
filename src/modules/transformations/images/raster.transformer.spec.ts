import { Readable, Writable } from 'node:stream';

import sharp from 'sharp';

import {
  gifOf,
  jpegOf,
  jpegRotated,
  jpegWithGps,
  pngBomb,
  pngOf,
  SVG,
} from '@/modules/users/photo/photo-fixtures';

import { JPEG_DEFAULTS, type JpegParams } from './image-options';
import { rasterTransformer } from './raster.transformer';

/** Runs the real converter in this process. */
async function convert(
  source: 'png' | 'jpeg',
  bytes: Buffer,
  options: Partial<JpegParams> = {},
) {
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  const target = source === 'png' ? 'jpeg' : 'png';
  const facts = await rasterTransformer(source, target).transform(
    Readable.from([bytes]),
    target === 'jpeg' ? { ...JPEG_DEFAULTS, ...options } : {},
    output,
  );
  const result = Buffer.concat(chunks);
  return { facts, result, meta: await sharp(result).metadata() };
}

/** Red, green and blue of the top left pixel. */
async function firstPixel(image: Buffer): Promise<number[]> {
  const data = await sharp(image).toColourspace('srgb').raw().toBuffer();
  return [...data.subarray(0, 3)];
}
/** JPEG is lossy: a colour comes back almost, not exactly, the same. */
async function expectColor(image: Buffer, expected: number[]) {
  const actual = await firstPixel(image);
  actual.forEach((value, i) =>
    expect(Math.abs(value - expected[i])).toBeLessThanOrEqual(3),
  );
}

const transparent = (alpha = 0) =>
  sharp({
    create: {
      width: 16,
      height: 16,
      channels: 4,
      background: { r: 0, g: 0, b: 255, alpha },
    },
  }).png();

const failsWith = (code: string) => ({ code }) as unknown as Error;

describe('PNG → JPEG', () => {
  it('same size, and reports it for the audit log', async () => {
    const { facts, meta } = await convert('png', await pngOf(30, 20));
    expect(meta).toMatchObject({ format: 'jpeg', width: 30, height: 20 });
    expect(facts).toEqual({ width: 30, height: 20 });
  });

  it('transparent areas become white by default, never black', async () => {
    const { result } = await convert('png', await transparent().toBuffer());
    await expectColor(result, [255, 255, 255]);
  });

  it('half-transparent pixels are mixed with the chosen background', async () => {
    const { result } = await convert('png', await transparent(0.5).toBuffer(), {
      background: '#ff0000',
    });
    await expectColor(result, [127, 0, 128]);
  });

  it.each([
    ['grey + alpha', () => transparent().toColourspace('b-w')],
    ['16 bits per channel', () => transparent().toColourspace('rgb16')],
    ['grey + alpha, 16 bits', () => transparent().toColourspace('grey16')],
    ['a palette', () => transparent().png({ palette: true })],
  ])('%s: the background keeps its color', async (_name, make) => {
    const { result } = await convert('png', await make().toBuffer(), {
      background: '#ff0000',
    });
    await expectColor(result, [255, 0, 0]);
  });

  it('a lower quality gives a smaller file', async () => {
    const noise = await sharp({
      create: {
        width: 200,
        height: 200,
        channels: 3,
        background: '#000000',
        noise: { type: 'gaussian', mean: 128, sigma: 30 },
      },
    })
      .png()
      .toBuffer();
    const low = await convert('png', noise, { quality: 10 });
    const high = await convert('png', noise, { quality: 95 });
    expect(low.result.length).toBeLessThan(high.result.length / 2);
  });
});

describe('JPEG → PNG', () => {
  it('applies the EXIF orientation: stored 200×100, really 100×200', async () => {
    const { facts, meta } = await convert('jpeg', await jpegRotated());
    expect(meta).toMatchObject({ format: 'png', width: 100, height: 200 });
    expect(meta.orientation).toBeUndefined();
    expect(facts).toEqual({ width: 100, height: 200 });
  });

  it('drops EXIF with GPS and every other metadata block', async () => {
    const input = await jpegWithGps();
    expect((await sharp(input).metadata()).exif).toBeDefined();

    const { result, meta } = await convert('jpeg', input);
    expect(meta.exif).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(result.includes('fixture-owner')).toBe(false);
  });

  it('a CMYK (print) JPEG becomes an RGB PNG', async () => {
    const cmyk = await sharp(await jpegOf(16, 16))
      .toColourspace('cmyk')
      .jpeg()
      .toBuffer();
    expect((await sharp(cmyk).metadata()).space).toBe('cmyk');
    expect((await convert('jpeg', cmyk)).meta.space).toBe('srgb');
  });
});

describe('refused', () => {
  it.each<[string, 'png' | 'jpeg', () => Promise<Buffer>]>([
    ['a JPEG named .png', 'png', () => jpegOf(8, 8)],
    ['a PNG named .jpg', 'jpeg', () => pngOf(8, 8)],
    ['a GIF', 'png', () => gifOf(8, 8)],
    // sharp could decode an SVG: it must never get one that skipped the SVG check.
    ['an SVG', 'png', () => Promise.resolve(SVG)],
  ])('%s → content_mismatch', async (_name, source, make) => {
    await expect(convert(source, await make())).rejects.toMatchObject(
      failsWith('content_mismatch'),
    );
  });

  it.each<[string, () => Buffer | Promise<Buffer>]>([
    ['a tiny file that declares 100000×100000', () => pngBomb()],
    ['4097 pixels wide', () => pngOf(4097, 1)],
    ['4097 pixels high', () => pngOf(1, 4097)],
  ])('%s → invalid_dimensions', async (_name, make) => {
    await expect(convert('png', await make())).rejects.toMatchObject(
      failsWith('invalid_dimensions'),
    );
  });

  it('exactly 4096×4096 is allowed', async () => {
    const { facts } = await convert('png', await pngOf(4096, 4096));
    expect(facts).toEqual({ width: 4096, height: 4096 });
  });

  it.each<['png' | 'jpeg', () => Promise<Buffer>]>([
    ['png', () => pngOf(300, 300)],
    ['jpeg', () => jpegOf(300, 300)],
  ])('a %s cut in half → invalid_image', async (source, make) => {
    const whole = await make();
    await expect(
      convert(source, whole.subarray(0, whole.length / 2)),
    ).rejects.toMatchObject(failsWith('invalid_image'));
  });

  it('a signature followed by garbage → invalid_image', async () => {
    const fake = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff]),
      Buffer.from('not really'),
    ]);
    await expect(convert('jpeg', fake)).rejects.toMatchObject(
      failsWith('invalid_image'),
    );
  });
});
