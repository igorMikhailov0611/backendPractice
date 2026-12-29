import { Readable, Writable } from 'node:stream';

import sharp from 'sharp';

import {
  JPEG_DEFAULTS,
  type JpegParams,
  type SvgSizeParams,
} from './image-options';
import { svgTransformer } from './svg.transformer';

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const RED = '<rect width="100%" height="100%" fill="#ff0000"/>';

/** Runs the real checker, renderer and encoder in this process. */
async function convert(
  target: 'png' | 'jpeg',
  svg: string,
  options: Partial<JpegParams> & SvgSizeParams = {},
) {
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  const facts = await svgTransformer(target).transform(
    Readable.from([Buffer.from(svg)]),
    target === 'jpeg' ? { ...JPEG_DEFAULTS, ...options } : options,
    output,
  );
  const result = Buffer.concat(chunks);
  const { data, info } = await sharp(result)
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    facts,
    meta: await sharp(result).metadata(),
    data,
    pixel: (x: number, y: number) => {
      const start = (y * info.width + x) * info.channels;
      return [...data.subarray(start, start + info.channels)];
    },
  };
}

/** Rounding of alpha, and JPEG itself, move a color a little. */
const expectColor = (actual: number[], expected: number[]) => {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((value, i) =>
    expect(Math.abs(value - expected[i])).toBeLessThanOrEqual(3),
  );
};

const failsWith = (code: string) => ({ code }) as unknown as Error;

describe('SVG → PNG', () => {
  it('draws at its own size, and reports it for the audit log', async () => {
    const { facts, meta, pixel } = await convert(
      'png',
      `<svg ${NS} width="30" height="20"><rect width="15" height="20" fill="#ff0000"/></svg>`,
    );
    expect(meta).toMatchObject({ format: 'png', width: 30, height: 20 });
    expect(facts).toEqual({ width: 30, height: 20 });
    expect(pixel(5, 10)).toEqual([255, 0, 0, 255]);
    expect(pixel(25, 10)).toEqual([0, 0, 0, 0]);
  });

  it('half-transparent colors keep their brightness', async () => {
    const { pixel } = await convert(
      'png',
      `<svg ${NS} width="10" height="10"><rect width="10" height="10" fill="#ff8000" fill-opacity="0.5"/></svg>`,
    );
    expectColor(pixel(5, 5), [255, 128, 0, 128]);
  });

  it('a larger width scales the drawing, not only the canvas', async () => {
    const { meta, pixel } = await convert(
      'png',
      `<svg ${NS} width="30" height="20"><rect width="30" height="20" fill="#ff0000"/></svg>`,
      { width: 300 },
    );
    expect(meta).toMatchObject({ width: 300, height: 200 });
    expect(pixel(299, 199)).toEqual([255, 0, 0, 255]);
  });

  it('a rounded side leaves no transparent line at the edge', async () => {
    const { meta, pixel } = await convert(
      'png',
      `<svg ${NS} viewBox="0 0 3 2">${RED}</svg>`,
      { width: 512 },
    );
    expect(meta).toMatchObject({ width: 512, height: 341 });
    for (const [x, y] of [
      [0, 170],
      [511, 170],
      [256, 0],
      [256, 340],
    ]) {
      expect(pixel(x, y)).toEqual([255, 0, 0, 255]);
    }
  });

  it('both sides: centered, not stretched, transparent margins', async () => {
    const { meta, pixel } = await convert(
      'png',
      `<svg ${NS} width="10" height="10">${RED}</svg>`,
      { width: 100, height: 40 },
    );
    expect(meta).toMatchObject({ width: 100, height: 40 });
    expect(pixel(29, 20)).toEqual([0, 0, 0, 0]);
    expect(pixel(30, 20)).toEqual([255, 0, 0, 255]);
    expect(pixel(69, 20)).toEqual([255, 0, 0, 255]);
    expect(pixel(70, 20)).toEqual([0, 0, 0, 0]);
  });

  it('gradients, <use> and <style> survive the rebuild', async () => {
    const { pixel } = await convert(
      'png',
      `<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink" width="30" height="10">
        <style>.b{fill:#0000ff}</style>
        <defs><linearGradient id="g"><stop stop-color="#00ff00"/></linearGradient>
        <rect id="r" width="10" height="10" fill="url(#g)"/></defs>
        <use xlink:href="#r"/><rect class="b" x="20" width="10" height="10"/></svg>`,
    );
    expect(pixel(5, 5)).toEqual([0, 255, 0, 255]);
    expect(pixel(25, 5)).toEqual([0, 0, 255, 255]);
  });

  it('4096×4096, the largest result', async () => {
    const { facts } = await convert(
      'png',
      `<svg ${NS} viewBox="0 0 1 1">${RED}</svg>`,
      { width: 4096 },
    );
    expect(facts).toEqual({ width: 4096, height: 4096 });
  });
});

describe('SVG → JPEG', () => {
  const HALF = `<svg ${NS} width="16" height="16"><rect width="16" height="16" fill="#0000ff" fill-opacity="0.5"/></svg>`;

  it('empty areas are white by default', async () => {
    const { meta, pixel } = await convert(
      'jpeg',
      `<svg ${NS} width="16" height="16"/>`,
    );
    expect(meta).toMatchObject({ format: 'jpeg', width: 16, height: 16 });
    expectColor(pixel(8, 8), [255, 255, 255]);
  });

  it('half-transparent areas are mixed with the background', async () => {
    const { pixel } = await convert('jpeg', HALF, { background: '#ff0000' });
    expectColor(pixel(8, 8), [127, 0, 128]);
  });

  it('the margins get the background too', async () => {
    const { pixel } = await convert('jpeg', HALF, {
      width: 64,
      height: 16,
      background: '#00ff00',
    });
    expectColor(pixel(4, 8), [0, 255, 0]);
    expectColor(pixel(60, 8), [0, 255, 0]);
  });
});

describe('refused', () => {
  it.each([
    [
      'unsafe_content',
      `<svg ${NS} width="9" height="9"><script>alert(1)</script></svg>`,
    ],
    ['invalid_dimensions', `<svg ${NS} width="1e9" height="1e9"/>`],
    ['invalid_syntax', `<svg ${NS}><g></svg>`],
    ['content_mismatch', '<html/>'],
  ])('%s', async (code, svg) => {
    await expect(convert('png', svg)).rejects.toMatchObject(failsWith(code));
  });
});
