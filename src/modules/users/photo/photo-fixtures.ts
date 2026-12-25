import { crc32, deflateSync } from 'node:zlib';

import sharp from 'sharp';

/**
 * Test images, generated in memory so the repo holds no binary fixtures. Used by
 * photo-processor.spec.ts and the photo e2e suite. Not imported by application code.
 */
const solid = (width: number, height: number, background = '#3a7bd5') =>
  sharp({ create: { width, height, channels: 3, background } });

export const pngOf = (width: number, height: number): Promise<Buffer> =>
  solid(width, height).png().toBuffer();

export const jpegOf = (width: number, height: number): Promise<Buffer> =>
  solid(width, height).jpeg().toBuffer();

export const webpOf = (width: number, height: number): Promise<Buffer> =>
  solid(width, height).webp().toBuffer();

export const gifOf = (width: number, height: number): Promise<Buffer> =>
  solid(width, height).gif().toBuffer();

/** A JPEG carrying EXIF: a copyright string and GPS coordinates (the privacy leak to strip). */
export const jpegWithGps = (): Promise<Buffer> =>
  solid(320, 240)
    .jpeg()
    .withExif({
      IFD0: { Copyright: 'fixture-owner' },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '52/1 30/1 0/1',
        GPSLongitudeRef: 'E',
        GPSLongitude: '13/1 24/1 0/1',
      },
    })
    .toBuffer();

/** Stored 200×100 with EXIF Orientation 6 ("rotate 90° clockwise to view"): really 100×200. */
export const jpegRotated = (): Promise<Buffer> =>
  solid(200, 100).jpeg().withMetadata({ orientation: 6 }).toBuffer();

/** Two DIFFERENT 64×64 frames (libwebp merges identical frames into one): an animated WebP. */
export const animatedWebp = async (): Promise<Buffer> =>
  sharp(
    [
      await solid(64, 64, '#ff0000').png().toBuffer(),
      await solid(64, 64, '#0000ff').png().toBuffer(),
    ],
    {
      join: { animated: true },
    },
  )
    .webp()
    .toBuffer();

export const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><script>alert(1)</script></svg>',
);

/**
 * A decompression bomb: a valid PNG header declaring `side`×`side` pixels, and almost no data.
 * Decoding it fully would need side² × 3 bytes (100000² ≈ 30 GB); the file is ~74 bytes. The tiny
 * IDAT is needed: libvips' PNG reader looks for the first data chunk while it reads the header.
 */
export function pngBomb(side = 100_000): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(side, 0);
  ihdr.writeUInt32BE(side, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.alloc(1024))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
