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
    description: 'Always null until the Users feature adds the column',
  })
  displayName: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '/users/{userId}/photo',
    description:
      'An API URL, never a storage key. Always null until avatars exist',
  })
  photoUrl: string | null;

  @ApiProperty({ enum: UserStatus, example: UserStatus.Active })
  status: UserStatus;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: string;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt: string;
}

export function toSafeProfile(user: User): SafeProfileDto {
  // Allowlist, field by field: a column added to User later (photo_key!) stays out of the response
  // until someone adds it here on purpose. Dates as ISO 8601 strings, as the contract says.
  return {
    id: user.id,
    email: user.email,
    displayName: null,
    photoUrl: null,
    status: user.status,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}
