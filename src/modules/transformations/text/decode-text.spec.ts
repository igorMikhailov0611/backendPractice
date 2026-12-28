import { Readable } from 'node:stream';

import { readText } from './decode-text';

const read = (...chunks: (Buffer | string)[]) =>
  readText(Readable.from(chunks.map((chunk) => Buffer.from(chunk as string))));

describe('decodeText', () => {
  it('keeps a character that is split between two chunks', async () => {
    const bytes = Buffer.from('a€b😀');
    for (let cut = 1; cut < bytes.length; cut++) {
      expect(await read(bytes.subarray(0, cut), bytes.subarray(cut))).toBe(
        'a€b😀',
      );
    }
  });

  it('drops a BOM at the start only, even one split between chunks', async () => {
    expect(
      await read(
        Buffer.from([0xef]),
        Buffer.from([0xbb, 0xbf]),
        'a',
        '\uFEFFb',
      ),
    ).toBe('a\uFEFFb');
  });

  it.each([
    ['a broken byte', Buffer.from([0x61, 0x62, 0x63, 0x64, 0x65, 0xff])],
    ['an unfinished last character', Buffer.from('abcdef€').subarray(0, -1)],
    ['the same in a very short file', Buffer.from([0xe2, 0x82])],
    ['UTF-16 LE', Buffer.from('\uFEFFname', 'utf16le')],
    ['UTF-16 BE', Buffer.from('\uFEFFname', 'utf16le').swap16()],
  ])('%s → invalid_encoding', async (_name, bytes) => {
    await expect(read(bytes)).rejects.toMatchObject({
      code: 'invalid_encoding',
    });
  });

  it.each([
    ['PNG', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])],
    ['JPEG', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01])],
    ['PDF', Buffer.from('%PDF-1.7')],
    ['ZIP', Buffer.from('PK\x03\x04rest')],
    ['a NUL byte', Buffer.from('name,age\0')],
    ['a NUL byte in a very short file', Buffer.from('a\0')],
  ])('%s → content_mismatch', async (_name, bytes) => {
    await expect(read(bytes)).rejects.toMatchObject({
      code: 'content_mismatch',
    });
  });
});
