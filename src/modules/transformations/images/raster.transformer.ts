import { buffer } from 'node:stream/consumers';

import sharp from 'sharp';

import { type RasterFormat, sniffFormat } from '@/core/images/sniff-format';

import { TransformFailure, type Transformer } from '../transformer';
import { encodeAs } from './encode-image';
import { IMAGE_MAX_SIDE, type ImageTarget } from './image-formats';

const MAX_PIXELS = IMAGE_MAX_SIDE * IMAGE_MAX_SIDE;

/**
 * PNG ↔ JPEG (image doc 1.2). Runs in the child process only.
 *
 * Cheap checks first, the full decode last: signature (415) → size from the header (400) → pixels. The
 * file is read whole, because its header must be judged before decoding; the upload limit bounds it.
 */
export const rasterTransformer = (
  source: RasterFormat,
  target: ImageTarget,
): Transformer => ({
  async transform(input, params, output) {
    const bytes = await buffer(input);
    if (sniffFormat(bytes) !== source) {
      throw new TransformFailure('content_mismatch');
    }

    const { channels } = await readHeader(bytes);
    const image = sharp(bytes, {
      // A second fence inside the decoder, in case the header lied.
      limitInputPixels: MAX_PIXELS,
      // Refuse damaged or cut-off data; mere warnings, common in camera files, are fine.
      failOn: 'error',
    })
      // No angle = apply the EXIF orientation. sharp writes no metadata unless asked, so without this a
      // phone photo would lose its orientation tag and stay sideways.
      .rotate();

    // Grey + alpha: sharp would flatten in greyscale and lose the colour of the background.
    if (target === 'jpeg' && channels === 2) image.pipelineColourspace('srgb');

    const { data, info } = await decoded(() =>
      encodeAs(image, target, params).toBuffer({ resolveWithObject: true }),
    );
    output.end(data);
    return { width: info.width, height: info.height };
  },
});

/** Header only, no pixels: a tiny file that declares 100000×100000 is refused without allocating it. */
async function readHeader(bytes: Buffer): Promise<sharp.Metadata> {
  // No pixel limit here, or sharp would report the oversize as a damaged file.
  const meta = await decoded(() =>
    sharp(bytes, { limitInputPixels: false, failOn: 'error' }).metadata(),
  );
  if (Math.max(meta.width, meta.height) > IMAGE_MAX_SIDE) {
    throw new TransformFailure('invalid_dimensions');
  }
  return meta;
}

/** Library errors → one safe code; their messages stay here. */
async function decoded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new TransformFailure('invalid_image');
  }
}
