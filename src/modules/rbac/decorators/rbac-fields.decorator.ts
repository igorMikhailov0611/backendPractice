import { applyDecorators } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

import {
  RBAC_DESCRIPTION_MAX_LENGTH,
  RBAC_NAME_MAX_LENGTH,
  RBAC_NAME_PATTERN,
} from '../entities/rbac-name';

/**
 * A role / permission / action name (rbac doc 1.3.2): "`name` is trimmed and lowercased. From 1 to 64
 * characters are allowed, matching `^[a-z][a-z0-9._-]{0,63}$`."
 *
 * @Transform runs BEFORE the validators, so ` Editor ` is accepted and stored as `editor`.
 * The pattern also enforces the length; the DB CHECK constraint is the safety net.
 */
export const RbacName = (example = 'editor') =>
  applyDecorators(
    ApiProperty({
      example,
      pattern: RBAC_NAME_PATTERN,
      maxLength: RBAC_NAME_MAX_LENGTH,
      description: 'Trimmed and lowercased by the server before validation.',
    }),
    Transform(({ value }: { value: unknown }) =>
      typeof value === 'string' ? value.trim().toLowerCase() : value,
    ),
    IsString(),
    Matches(new RegExp(RBAC_NAME_PATTERN), {
      message:
        'name must be 1–64 characters: a lowercase letter, then letters, digits, ".", "_" or "-"',
    }),
  );

/**
 * Optional free text (rbac doc 1.3.2): "After trimming, `description` contains at most 500 characters.
 * An empty string is stored as `null`." Missing, `null` and `''` all end up as `null`.
 */
export const RbacDescription = () =>
  applyDecorators(
    ApiProperty({
      required: false,
      nullable: true,
      type: String,
      maxLength: RBAC_DESCRIPTION_MAX_LENGTH,
      description: 'Trimmed; an empty string is stored as null.',
    }),
    Transform(({ value }: { value: unknown }) => {
      if (typeof value !== 'string') return value;
      const trimmed = value.trim();
      return trimmed === '' ? null : trimmed;
    }),
    // IsOptional skips the rules below for undefined AND null, so '' → null passes.
    IsOptional(),
    IsString(),
    MaxLength(RBAC_DESCRIPTION_MAX_LENGTH),
  );

/** Max actions per permission (rbac doc 1.3.3: "from 1 to 64 unique values"). */
export const RBAC_MAX_ACTIONS = 64;

/**
 * An action list, normalized BEFORE @ArrayUnique, so `["read", " READ "]` is a duplicate (→ 400),
 * not two actions. "A repeated action in the array is a **400** error." (rbac doc 1.3.3, 1.4)
 *
 * - permissions (`optional: false`, the default): "from 1 to 64 unique values" (rbac doc 1.3.3);
 * - grants (`optional: true`): "A missing or empty `actions` means every current and future action
 *   of that permission" (rbac doc 1.3.4), so 0 items and a missing field are both valid.
 */
export const RbacActionList = ({ optional = false } = {}) =>
  applyDecorators(
    ApiProperty({
      type: [String],
      required: !optional,
      minItems: optional ? 0 : 1,
      maxItems: RBAC_MAX_ACTIONS,
      uniqueItems: true,
      example: ['read', 'update'],
      description: optional
        ? 'Missing or empty = every current and future action of the permission. ' +
          'Each action is trimmed and lowercased. Duplicates are rejected.'
        : 'Each action is trimmed and lowercased, same format as a name. Duplicates are rejected.',
    }),
    Transform(({ value }: { value: unknown }) =>
      Array.isArray(value)
        ? value.map((item: unknown) =>
            typeof item === 'string' ? item.trim().toLowerCase() : item,
          )
        : value,
    ),
    // Only the optional list skips the rules when the field is missing (or null).
    ...(optional ? [IsOptional()] : []),
    IsArray(),
    ArrayMinSize(optional ? 0 : 1),
    ArrayMaxSize(RBAC_MAX_ACTIONS),
    ArrayUnique({ message: 'actions must not contain duplicates' }),
    IsString({ each: true }),
    Matches(new RegExp(RBAC_NAME_PATTERN), {
      each: true,
      message:
        'each action must be 1–64 characters: a lowercase letter, then letters, digits, ".", "_" or "-"',
    }),
  );
