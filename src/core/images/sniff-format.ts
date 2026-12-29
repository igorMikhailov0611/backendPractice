export type RasterFormat = 'jpeg' | 'png' | 'webp';

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/**
 * The container by its first bytes ("magic numbers"), never by the name or the client's MIME:
 * - JPEG: FF D8 FF
 * - PNG:  89 'PNG' 0D 0A 1A 0A
 * - WebP: 'RIFF' <4-byte size> 'WEBP'
 * Anything else (GIF, SVG, AVIF, HEIC, a renamed HTML file…) → null. This check also keeps SVG away
 * from sharp, whose libvips build CAN decode SVG (librsvg): XML with external references is not
 * something to feed a decoder on the server.
 */
export function sniffFormat(bytes: Buffer): RasterFormat | null {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'jpeg';
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return 'png';
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}
