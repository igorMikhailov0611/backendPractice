import { ApiProperty } from '@nestjs/swagger';

/**
 * A user's roles as the API returns them (rbac doc 1.3.5): "`userId` and `roleIds`".
 * "The response contains no email, password, hash, JWT, cookies, or user profile fields."
 * `roleIds` is sorted, so the same assignment always serializes the same way.
 */
export class UserRolesDto {
  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty({ type: [String], format: 'uuid' })
  roleIds: string[];
}
