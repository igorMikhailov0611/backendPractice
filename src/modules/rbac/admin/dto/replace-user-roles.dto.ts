import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayUnique, IsArray, IsUUID } from 'class-validator';

/**
 * Body of `PUT /admin/rbac/users/{userId}/roles` (rbac doc 1.3.5): "`roleIds: string[]`; fully
 * replace the user's role list. Every value in `roleIds` must exist and must not repeat. An empty
 * array is allowed and removes every role."
 *
 * The DTO checks only the FORMAT (UUIDs, no repeats → 400). Whether each role exists is a database
 * question, answered by UserRolesService (404).
 */
export class ReplaceUserRolesDto {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    uniqueItems: true,
    example: [],
    description:
      'The complete new role list. Empty = remove every role. Duplicates are rejected.',
  })
  // UUIDs are case-insensitive, ArrayUnique compares strings: lowercase first, so `A…` and `a…`
  // are a duplicate (400), not two ids that Postgres would then see as the same row (500 on the PK).
  @Transform(({ value }: { value: unknown }) =>
    Array.isArray(value)
      ? value.map((item: unknown) =>
          typeof item === 'string' ? item.toLowerCase() : item,
        )
      : value,
  )
  @IsArray()
  @ArrayUnique({ message: 'roleIds must not contain duplicates' })
  @IsUUID('all', { each: true })
  roleIds: string[];
}
