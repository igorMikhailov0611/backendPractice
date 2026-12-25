import { applyDecorators } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, ValidateBy } from 'class-validator';

/** Update doc "Model": `display_name` is 1 to 80 code points. Same bound as CHK_users_display_name. */
export const DISPLAY_NAME_MAX_CODE_POINTS = 80;

/** C0 controls, DEL and C1 controls: the same ranges as the regex in CHK_users_display_name. */
// no-control-regex guards against control chars matched BY ACCIDENT; here finding them is the point.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;

/**
 * The string as it will be stored (update doc "Profile field normalization"): trim, then NFC.
 * Internal spaces, letter case and script are kept; NFC never transliterates (that would be NFKC).
 *
 * `trim()` already strips Unicode White_Space (NBSP U+00A0, ideographic space U+3000, …) plus the
 * line terminators, so no hand-written regex is needed. Trimming first means an edge `\n` or `\t`
 * is removed before the control-character check, while an INTERNAL one still fails it.
 */
export function normalizeDisplayName(raw: string): string {
  return raw.trim().normalize('NFC');
}

/**
 * Called with the NORMALIZED value. Counts code points (`[...name]`), not UTF-16 units
 * (`name.length`): '😀' is 1 code point but 2 units, and Postgres `char_length` counts code points.
 */
export function isValidDisplayName(name: string): boolean {
  const codePoints = [...name].length;
  return (
    codePoints >= 1 &&
    codePoints <= DISPLAY_NAME_MAX_CODE_POINTS &&
    !CONTROL_CHARS.test(name)
  );
}

/**
 * The `displayName` field of the profile-editing DTO.
 * - absent → not sent (the field is not touched);
 * - `null` → clear the name (`@IsOptional` skips the validators for null AND undefined);
 * - string → normalized by @Transform (runs before the validators), then checked.
 * Anything else (number, object…) → 400 from @IsString.
 */
export const DisplayNameField = () =>
  applyDecorators(
    ApiPropertyOptional({
      type: String,
      nullable: true,
      maxLength: DISPLAY_NAME_MAX_CODE_POINTS,
      example: 'Ada Lovelace',
      description:
        '`null` clears the name. Trimmed and NFC-normalized by the server, then 1–80 code points ' +
        'without control characters.',
    }),
    IsOptional(),
    Transform(({ value }: { value: unknown }) =>
      typeof value === 'string' ? normalizeDisplayName(value) : value,
    ),
    IsString(),
    ValidateBy({
      name: 'isDisplayName',
      validator: {
        validate: (value: unknown) =>
          typeof value === 'string' && isValidDisplayName(value),
        defaultMessage: () =>
          `displayName must be 1–${DISPLAY_NAME_MAX_CODE_POINTS} characters without control characters`,
      },
    }),
  );
