import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsIn, MaxLength, ValidateIf } from 'class-validator';

import { UserStatus } from '@/modules/users/entities/user.entity';

import { DisplayNameField } from './display-name';

/** The only statuses an admin PATCH may set (update doc "Model"): the rest belong to registration / deletion. */
export const PATCHABLE_STATUSES = [
  UserStatus.Active,
  UserStatus.Blocked,
] as const;
export type PatchableStatus = (typeof PATCHABLE_STATUSES)[number];

/** Only "was it sent?": `null` must reach the validators, so `email: null` / `status: null` → 400. */
const IfSent = () => ValidateIf((_, value: unknown) => value !== undefined);

/**
 * Body of `PATCH /users/{userId}` (update doc 1.3.1): 1–3 of the fields below.
 * - `displayName`: Self and Admin.
 * - `email`, `status`: Admin only. Being VALID here says nothing about being ALLOWED: the controller
 *   requires `users@update_any` as soon as either is present, even on the caller's own id (403).
 *
 * Unknown fields (`id`, `photoUrl`, `password`, roles…) → 400 from the global ValidationPipe
 * (`forbidNonWhitelisted`). Repeated keys and a non-object body → 400 from StrictJsonBodyInterceptor.
 * An empty body → 400 in the handler (`sentFields` is empty): class-validator has no "at least one
 * property" rule.
 */
export class UpdateUserDto {
  @DisplayNameField()
  displayName?: string | null;

  @ApiPropertyOptional({
    format: 'email',
    maxLength: 254,
    example: 'user@example.com',
    description:
      'Admin only (users@update_any). Trimmed and lowercased; `+tag` is kept. Replaces the email ' +
      'directly and cancels the user’s pending email-change challenge.',
  })
  @IfSent()
  // Same normalization as registration (NormalizedEmail), so the users_email CHECK and the unique
  // index compare like with like. Non-strings pass through unchanged and fail @IsEmail.
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail({}, { message: 'email must be a valid email address' })
  // Update doc 1.3.1: "must not exceed 254 characters" (RFC 5321 path limit), stricter than the column.
  @MaxLength(254)
  email?: string;

  @ApiPropertyOptional({
    enum: PATCHABLE_STATUSES,
    description:
      'Admin only (users@update_any). Only active ↔ blocked; blocking cannot remove the last active rbac@manage holder (409).',
  })
  @IfSent()
  @IsIn(PATCHABLE_STATUSES, { message: 'status must be active or blocked' })
  status?: PatchableStatus;
}

/** The fields a PATCH may carry, in the order the audit line lists them. */
export const UPDATABLE_FIELDS = ['displayName', 'email', 'status'] as const;
export type UpdatableField = (typeof UPDATABLE_FIELDS)[number];

/** Fields that need `users@update_any` even on the caller's own id (update doc 1.3.1 step 5). */
export const ADMIN_ONLY_FIELDS: ReadonlySet<UpdatableField> = new Set([
  'email',
  'status',
]);

/**
 * Which fields the client actually sent. `!== undefined`, not `in` or `Object.keys`: with
 * `target: ES2023` TypeScript emits class fields as real properties, so the DTO instance has
 * `displayName: undefined` even when the body didn't mention it. `null` IS sent (it clears).
 */
export function sentFields(dto: UpdateUserDto): UpdatableField[] {
  return UPDATABLE_FIELDS.filter((field) => dto[field] !== undefined);
}
