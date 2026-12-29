import type { Sharp } from 'sharp';

import type { TransformParams } from '../transformer';
import type { ImageTarget } from './image-formats';
import type { JpegParams } from './image-options';

/** The last step of every image conversion. sharp writes no metadata unless asked. */
export function encodeAs(
  image: Sharp,
  target: ImageTarget,
  params: TransformParams,
): Sharp {
  if (target === 'png') return image.png();
  const { quality, background } = params as JpegParams;
  // JPEG has no transparency; without a background, transparent areas turn black.
  return image.flatten({ background }).jpeg({ quality });
}
