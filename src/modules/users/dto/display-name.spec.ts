import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { isValidDisplayName, normalizeDisplayName } from './display-name';
import { UpdateUserDto } from './update-user.dto';

describe('normalizeDisplayName', () => {
  it('trims ASCII and Unicode whitespace at both ends (NBSP, ideographic space, newline)', () => {
    expect(normalizeDisplayName('  Ada  ')).toBe('Ada');
    expect(normalizeDisplayName('\u00A0\u3000Ada\n\t')).toBe('Ada');
  });

  it('keeps internal spaces, letter case and script', () => {
    expect(normalizeDisplayName('Ada  LOVELACE Ёжик')).toBe(
      'Ada  LOVELACE Ёжик',
    );
  });

  it('applies NFC: "e" + combining acute becomes one precomposed "é"', () => {
    const decomposed = 'Cafe\u0301';
    expect(normalizeDisplayName(decomposed)).toBe('Caf\u00E9');
    expect(normalizeDisplayName(decomposed)).toHaveLength(4);
  });

  it('does not transliterate or fold compatibility forms (NFC, not NFKC)', () => {
    expect(normalizeDisplayName('ﬁ')).toBe('ﬁ'); // U+FB01 ligature stays
  });
});

describe('isValidDisplayName (on an already normalized value)', () => {
  it.each([
    ['1 character', 'A'],
    ['80 ASCII characters', 'a'.repeat(80)],
    ['80 emoji: 80 code points but 160 UTF-16 units', '😀'.repeat(80)],
    ['internal space', 'Ada Lovelace'],
  ])('accepts %s', (_, name) => {
    expect(isValidDisplayName(name)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['81 characters', 'a'.repeat(81)],
    ['81 emoji', '😀'.repeat(81)],
    ['NUL', 'A\u0000B'],
    ['BEL (C0)', 'A\u0007B'],
    ['internal newline', 'Ada\nLovelace'],
    ['DEL', 'A\u007FB'],
    ['C1 control (U+0085)', 'A\u0085B'],
    ['U+009F', 'A\u009FB'],
  ])('rejects %s', (_, name) => {
    expect(isValidDisplayName(name)).toBe(false);
  });

  it('allows U+00A0 inside (it is the first code point after the C1 range)', () => {
    expect(isValidDisplayName('A\u00A0B')).toBe(true);
  });
});

describe('UpdateUserDto.displayName (decorator wiring)', () => {
  const check = (body: object) => {
    const dto = plainToInstance(UpdateUserDto, body);
    return { dto, errors: validateSync(dto) };
  };

  it('stores the normalized value', () => {
    const { dto, errors } = check({ displayName: '  Cafe\u0301 ' });
    expect(errors).toEqual([]);
    expect(dto.displayName).toBe('Caf\u00E9');
  });

  it('null passes (clears the name)', () => {
    expect(check({ displayName: null }).errors).toEqual([]);
  });

  it('whitespace-only is empty after trimming → invalid', () => {
    expect(check({ displayName: '   ' }).errors).toHaveLength(1);
  });

  it('a non-string → invalid', () => {
    expect(check({ displayName: 42 }).errors).toHaveLength(1);
  });

  it('edge control whitespace is trimmed away, so it is accepted', () => {
    const { dto, errors } = check({ displayName: '\nAda\r\n' });
    expect(errors).toEqual([]);
    expect(dto.displayName).toBe('Ada');
  });
});
