import type { Config } from '@/core/config/config.types';

import type { Direction } from '../transformer-registry';

interface ImageSource {
  extensions: readonly string[];
  /** Declared types accepted for this format. No generic type: every client knows an image's type. */
  mimeTypes: readonly string[];
  maxBytesKey: keyof Config;
}

/** Longest side of any image, in or out (image doc 1.1). The pixel limit, 16,777,216, is its square. */
export const IMAGE_MAX_SIDE = 4096;

/** What `/api/images/convert` reads. */
export const IMAGE_SOURCES: Readonly<Record<string, ImageSource>> = {
  png: {
    extensions: ['png'],
    mimeTypes: ['image/png'],
    maxBytesKey: 'TRANSFORM_MAX_INPUT_BYTES_PNG',
  },
  jpeg: {
    extensions: ['jpg', 'jpeg'],
    mimeTypes: ['image/jpeg'],
    maxBytesKey: 'TRANSFORM_MAX_INPUT_BYTES_JPEG',
  },
  svg: {
    extensions: ['svg'],
    mimeTypes: ['image/svg+xml'],
    maxBytesKey: 'TRANSFORM_MAX_INPUT_BYTES_SVG',
  },
};

export type ImageTarget = 'png' | 'jpeg';

const direction = (source: string, target: ImageTarget): Direction => ({
  type: 'image',
  source,
  target,
  contentType: `image/${target}`,
  extension: target,
});

/** A written list, not "every format to every other": raster → SVG must never appear (image doc 1.2). */
export const IMAGE_DIRECTIONS: readonly Direction[] = [
  direction('png', 'jpeg'),
  direction('jpeg', 'png'),
  direction('svg', 'png'),
  direction('svg', 'jpeg'),
];
