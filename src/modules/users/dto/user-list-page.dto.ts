import { ApiProperty } from '@nestjs/swagger';

import { SafeProfileDto } from './safe-profile.dto';

/**
 * 200 of `GET /admin/users` (listing doc 1.3.1 "Response"): 0..limit safe profiles and the next
 * cursor. No `totalCount`, page number or previous cursor, by design.
 */
export class UserListPageDto {
  @ApiProperty({ type: [SafeProfileDto] })
  items: SafeProfileDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Opaque cursor for the next page; `null` = the walk is over. Valid 15 minutes from the first page.',
  })
  nextCursor: string | null;
}
