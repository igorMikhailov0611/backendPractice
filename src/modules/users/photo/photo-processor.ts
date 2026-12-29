import sharp from 'sharp';

import { type RasterFormat, sniffFormat } from '@/core/images/sniff-format';

/** Update doc 1.3.4 file rules. One place for every number, so tests and docs read the same values. */
export const PHOTO_MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
export const PHOTO_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
export const PHOTO_MIN_SIDE = 64;
export const PHOTO_MAX_SIDE = 4096;
/** The output fits inside FRAME×FRAME; a smaller image is never enlarged. */
export const PHOTO_FRAME = 1024;
export const PHOTO_OUTPUT_TYPE = 'image/webp';

/** The only declared MIME type accepted for each container. */
const MIME_OF: Record<RasterFormat, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

/**
 * Why a file was refused. The controller maps `unsupported_type` → 415 and every other reason → 400
 * (doc 1.4: "an unsupported container → 415, damaged contents → 400").
 */
export type PhotoRejection =
  | 'unsupported_type' // not JPEG/PNG/WebP by signature, or the declared MIME disagrees
  | 'invalid_image' // the decoder refused it: damaged, truncated, or not what the signature claims
  | 'animated' // more than one frame
  | 'bad_dimensions' // outside 64..4096 on either side (also catches decompression bombs)
  | 'output_too_large'; // the WebP is still over 2 MiB

export type PhotoResult =
  | { ok: true; webp: Buffer; width: number; height: number }
  | { ok: false; reason: PhotoRejection };

/**
 * Upload bytes → one safe WebP (update doc 1.3.4 "File rules" 2–5). Pure apart from CPU work: no
 * storage, no DB, so every rule is unit-testable on fixture images.
 *
 * Order: cheap checks first, the full decode last.
 *   1. signature → container (415 if unknown)
 *   2. declared MIME must name the same container (415)
 *   3. header metadata: format agrees, one frame, 64..4096 px (400) — BEFORE decoding pixels, so a
 *      small file that declares 100000×100000 is refused without allocating ~30 GB
 *   4. full decode + EXIF orientation + downscale + WebP without metadata (400 if damaged)
 *   5. output ≤ 2 MiB (400)
 */
export async function normalizePhoto(
  bytes: Buffer,
  declaredMime: string,
): Promise<PhotoResult> {
  const format = sniffFormat(bytes);
  if (!format || MIME_OF[format] !== declaredMime.trim().toLowerCase()) {
    return { ok: false, reason: 'unsupported_type' };
  }

  // `limitInputPixels`: a second fence inside libvips, in case a header lies about its size.
  // `failOn: 'error'`: a decode ERROR (truncated data, bad checksum) rejects the file; mere
  // warnings, which many valid camera JPEGs produce, do not.
  const options = {
    limitInputPixels: PHOTO_MAX_SIDE * PHOTO_MAX_SIDE,
    failOn: 'error',
  } as const;

  let meta: sharp.Metadata;
  try {
    // Header only: no pixel is decoded here, so no pixel limit is needed (with one, libvips would
    // refuse a bomb as an opaque error before our explicit, better-named size check below).
    // `animated: true` makes `pages` count every frame instead of reading only the first.
    meta = await sharp(bytes, {
      failOn: 'error',
      limitInputPixels: false,
      animated: true,
    }).metadata();
  } catch {
    return { ok: false, reason: 'invalid_image' };
  }
  if (meta.format !== format) {
    // The signature says PNG but the decoder found something else: a crafted or broken file.
    return { ok: false, reason: 'invalid_image' };
  }
  if ((meta.pages ?? 1) > 1) {
    return { ok: false, reason: 'animated' };
  }
  const { width, height } = meta;
  if (
    !width ||
    !height ||
    Math.min(width, height) < PHOTO_MIN_SIDE ||
    Math.max(width, height) > PHOTO_MAX_SIDE
  ) {
    return { ok: false, reason: 'bad_dimensions' };
  }

  let output: { data: Buffer; info: sharp.OutputInfo };
  try {
    output = await sharp(bytes, options)
      // No argument = apply the EXIF Orientation tag, so a phone photo is not shown sideways once
      // the tag is gone (the re-encode below drops all EXIF).
      .rotate()
      .resize(PHOTO_FRAME, PHOTO_FRAME, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      // sharp writes NO metadata unless asked (`keepMetadata`, `withExif`…): EXIF incl. GPS, ICC,
      // XMP and comments from the original container are all gone.
      .webp({ quality: 82 })
      .toBuffer({ resolveWithObject: true });
  } catch {
    return { ok: false, reason: 'invalid_image' };
  }

  if (output.data.length > PHOTO_MAX_OUTPUT_BYTES) {
    return { ok: false, reason: 'output_too_large' };
  }
  return {
    ok: true,
    webp: output.data,
    width: output.info.width,
    height: output.info.height,
  };
}
