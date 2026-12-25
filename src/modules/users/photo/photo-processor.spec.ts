import sharp from 'sharp';

import {
  animatedWebp,
  gifOf,
  jpegOf,
  jpegRotated,
  jpegWithGps,
  pngBomb,
  pngOf,
  SVG,
  webpOf,
} from './photo-fixtures';
import {
  normalizePhoto,
  PHOTO_MAX_OUTPUT_BYTES,
  type PhotoResult,
  sniffFormat,
} from './photo-processor';

const ok = (result: PhotoResult) => {
  if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);
  return result;
};

describe('sniffFormat', () => {
  it('recognizes JPEG, PNG and WebP by their first bytes', async () => {
    expect(sniffFormat(await jpegOf(8, 8))).toBe('jpeg');
    expect(sniffFormat(await pngOf(8, 8))).toBe('png');
    expect(sniffFormat(await webpOf(8, 8))).toBe('webp');
  });

  it.each([
    ['GIF', () => gifOf(8, 8)],
    ['SVG', () => Promise.resolve(SVG)],
    ['empty', () => Promise.resolve(Buffer.alloc(0))],
    [
      'RIFF that is not WebP',
      () => Promise.resolve(Buffer.from('RIFF\0\0\0\0WAVEfmt ')),
    ],
  ])('%s → null', async (_, make) => {
    expect(sniffFormat(await make())).toBeNull();
  });
});

describe('normalizePhoto', () => {
  describe('accepted', () => {
    it.each([
      ['JPEG', () => jpegOf(300, 200), 'image/jpeg'],
      ['PNG', () => pngOf(300, 200), 'image/png'],
      ['WebP', () => webpOf(300, 200), 'image/webp'],
    ])(
      '%s → one WebP, same size when it already fits',
      async (_, make, mime) => {
        const result = ok(await normalizePhoto(await make(), mime));

        expect(sniffFormat(result.webp)).toBe('webp');
        expect([result.width, result.height]).toEqual([300, 200]);
      },
    );

    it('a declared MIME in another case / with spaces still names the container', async () => {
      ok(await normalizePhoto(await pngOf(64, 64), ' IMAGE/PNG '));
    });

    it('scales down proportionally into the 1024×1024 frame', async () => {
      const result = ok(
        await normalizePhoto(await pngOf(4000, 2000), 'image/png'),
      );

      expect([result.width, result.height]).toEqual([1024, 512]);
    });

    it('never enlarges a small image (64×64 stays 64×64)', async () => {
      const result = ok(await normalizePhoto(await pngOf(64, 64), 'image/png'));

      expect([result.width, result.height]).toEqual([64, 64]);
    });

    it('applies EXIF orientation: stored 200×100 + "rotate 90°" → 100×200', async () => {
      const result = ok(
        await normalizePhoto(await jpegRotated(), 'image/jpeg'),
      );

      expect([result.width, result.height]).toEqual([100, 200]);
    });

    it('strips EXIF (GPS included), ICC and every other metadata block', async () => {
      const input = await jpegWithGps();
      expect((await sharp(input).metadata()).exif).toBeDefined();

      const result = ok(await normalizePhoto(input, 'image/jpeg'));
      const meta = await sharp(result.webp).metadata();

      expect(meta.exif).toBeUndefined();
      expect(meta.icc).toBeUndefined();
      expect(meta.xmp).toBeUndefined();
      expect(result.webp.includes('fixture-owner')).toBe(false);
    });

    it('the output is at most 2 MiB', async () => {
      const result = ok(
        await normalizePhoto(await pngOf(4096, 4096), 'image/png'),
      );

      expect(result.webp.length).toBeLessThanOrEqual(PHOTO_MAX_OUTPUT_BYTES);
    });
  });

  describe('415 unsupported_type', () => {
    it.each([
      ['an SVG', () => Promise.resolve(SVG), 'image/svg+xml'],
      ['an SVG declared as PNG', () => Promise.resolve(SVG), 'image/png'],
      ['a GIF', () => gifOf(64, 64), 'image/gif'],
      ['a GIF declared as PNG', () => gifOf(64, 64), 'image/png'],
      ['PNG bytes declared as JPEG', () => pngOf(64, 64), 'image/jpeg'],
      ['JPEG bytes declared as image/jpg', () => jpegOf(64, 64), 'image/jpg'],
      [
        'a WebP declared as octet-stream',
        () => webpOf(64, 64),
        'application/octet-stream',
      ],
    ])('%s', async (_, make, mime) => {
      expect(await normalizePhoto(await make(), mime)).toEqual({
        ok: false,
        reason: 'unsupported_type',
      });
    });
  });

  describe('400', () => {
    it('a decompression bomb (100000×100000 declared, ~74 bytes) → bad_dimensions, fast', async () => {
      const startedAt = Date.now();

      expect(await normalizePhoto(pngBomb(), 'image/png')).toEqual({
        ok: false,
        reason: 'bad_dimensions',
      });
      expect(Date.now() - startedAt).toBeLessThan(1000);
    });

    it.each([
      ['63×63', 63, 63],
      ['4097×64', 4097, 64],
      ['64×4097', 64, 4097],
    ])('%s → bad_dimensions', async (_, w, h) => {
      expect(await normalizePhoto(await pngOf(w, h), 'image/png')).toEqual({
        ok: false,
        reason: 'bad_dimensions',
      });
    });

    it('an animated WebP → animated', async () => {
      expect(await normalizePhoto(await animatedWebp(), 'image/webp')).toEqual({
        ok: false,
        reason: 'animated',
      });
    });

    it('a truncated PNG (valid header, data cut off) → invalid_image', async () => {
      const full = await pngOf(300, 300);
      const truncated = full.subarray(0, Math.floor(full.length / 2));

      expect(await normalizePhoto(truncated, 'image/png')).toEqual({
        ok: false,
        reason: 'invalid_image',
      });
    });

    it('a JPEG signature followed by garbage → invalid_image', async () => {
      const fake = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff]),
        Buffer.from('not really'),
      ]);

      expect(await normalizePhoto(fake, 'image/jpeg')).toEqual({
        ok: false,
        reason: 'invalid_image',
      });
    });
  });
});
