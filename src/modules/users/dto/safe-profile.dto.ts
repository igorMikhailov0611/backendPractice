import { ApiProperty } from '@nestjs/swagger';

import { User, UserStatus } from '../entities/user.entity';

/**
 * The ONLY shape in which a user leaves the API (spec §4 "Safe Profile Contract"): exactly 7 fields.
 * "Never expose password hashes, challenge secrets, internal storage keys (`photo_key`), audit
 * revisions, or JWT payloads." The registration endpoints are the one exception (`{id, email, status}`).
 */
export class SafeProfileDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'email', example: 'user@example.com' })
  email: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'Ada Lovelace',
    description: '1–80 characters, NFC; null when not set',
  })
  displayName: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'https://api.example.com/users/{userId}/photo',
    description:
      'Absolute URL of the protected photo endpoint, never a storage address. ' +
      'null when there is no photo, or the account is deleting/deleted',
  })
  photoUrl: string | null;

  @ApiProperty({ enum: UserStatus, example: UserStatus.Active })
  status: UserStatus;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: string;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt: string;
}

/** The columns the projector reads (= what `UsersService.findProfileById` selects). */
export type SafeProfileSource = Pick<
  User,
  | 'id'
  | 'email'
  | 'displayName'
  | 'photoKey'
  | 'status'
  | 'createdAt'
  | 'updatedAt'
>;

/**
 * Statuses whose photo stays viewable: every live account (viewing doc "Concepts": only
 * deleting/deleted lose it). An allowlist, so a status added later is hidden until listed here.
 * Not the same rule as the access check, where only `active` may act.
 */
const PHOTO_VISIBLE_STATUSES: ReadonlySet<UserStatus> = new Set([
  UserStatus.Pending,
  UserStatus.Active,
  UserStatus.Blocked,
]);

/**
 * Does this user have a photo that viewers may see? (viewing doc 1.3.2 + "Concepts")
 *
 * One rule for both places that need it, so they can never disagree:
 * - `toSafeProfile`: true → `photoUrl` is set, false → `photoUrl: null`;
 * - `GET /users/{id}/photo` (step 6): false → 404 WITHOUT calling storage.
 *
 * A deleting/deleted account may still hold a `photo_key`: the deletion worker needs it to finish
 * idempotently, and may already have removed the object. The key alone is not enough.
 *
 * A type guard: after `if (isPhotoVisible(ref))` TypeScript knows `ref.photoKey` is a `string`,
 * so the photo endpoint passes it to storage without a `!`.
 */
export function isPhotoVisible<T extends Pick<User, 'status' | 'photoKey'>>(
  row: T,
): row is T & { photoKey: string } {
  // Truthy, not `!== null`: an empty key is not a key.
  return Boolean(row.photoKey) && PHOTO_VISIBLE_STATUSES.has(row.status);
}

/**
 * Entity row → 7-field contract. Pure: the base URL comes in as an argument (from
 * `PUBLIC_API_BASE_URL`, validated at boot: no trailing slash), so tests need no DI.
 */
export function toSafeProfile(
  row: SafeProfileSource,
  publicApiBaseUrl: string,
): SafeProfileDto {
  // Allowlist, field by field: a column added to User later stays out of the response until someone
  // adds it here on purpose. `photoKey` is read but never copied. Dates as ISO 8601 strings.
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    // Built from id + config, not from the key: the key, path or bucket never reach the client.
    photoUrl: isPhotoVisible(row)
      ? `${publicApiBaseUrl}/users/${row.id}/photo`
      : null,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
