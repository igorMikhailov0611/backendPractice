import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { SaveRoleDto } from './save-role.dto';

/** Same steps as the global ValidationPipe: transform the plain body, then validate. */
const check = (body: Record<string, unknown>) => {
  const dto = plainToInstance(SaveRoleDto, body);
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, failed: errors.map((e) => e.property) };
};

describe('SaveRoleDto', () => {
  it('accepts a name alone', () => {
    expect(check({ name: 'editor' }).failed).toEqual([]);
  });

  it('rejects unknown fields', () => {
    expect(check({ name: 'editor', id: 'x' }).failed).toEqual(['id']);
  });

  describe('name', () => {
    it('trims and lowercases before validating', () => {
      const { dto, failed } = check({ name: '  Content.Editor_1 ' });
      expect(failed).toEqual([]);
      expect(dto.name).toBe('content.editor_1');
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['only spaces', '   '],
      ['starts with a digit', '1admin'],
      ['starts with a dot', '.admin'],
      ['contains a space', 'content editor'],
      ['contains a non-ASCII letter', 'админ'],
      ['65 characters', 'a'.repeat(65)],
      ['not a string', 42],
    ])('rejects %s', (_label, name) => {
      expect(check({ name }).failed).toEqual(['name']);
    });

    it('accepts exactly 64 characters', () => {
      expect(check({ name: 'a'.repeat(64) }).failed).toEqual([]);
    });
  });

  describe('description', () => {
    it('is trimmed', () => {
      expect(check({ name: 'r', description: '  hi  ' }).dto.description).toBe(
        'hi',
      );
    });

    it.each([
      ['an empty string', ''],
      ['only spaces', '   '],
      ['null', null],
    ])('%s becomes null and passes', (_label, description) => {
      const { dto, failed } = check({ name: 'r', description });
      expect(failed).toEqual([]);
      expect(dto.description).toBeNull();
    });

    it('500 characters after trimming pass, 501 fail', () => {
      expect(
        check({ name: 'r', description: ` ${'d'.repeat(500)} ` }).failed,
      ).toEqual([]);
      expect(check({ name: 'r', description: 'd'.repeat(501) }).failed).toEqual(
        ['description'],
      );
    });

    it('rejects a non-string', () => {
      expect(check({ name: 'r', description: 5 }).failed).toEqual([
        'description',
      ]);
    });
  });
});
