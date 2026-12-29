import {
  gifOf,
  jpegOf,
  pngOf,
  SVG,
  webpOf,
} from '@/modules/users/photo/photo-fixtures';

import { sniffFormat } from './sniff-format';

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
