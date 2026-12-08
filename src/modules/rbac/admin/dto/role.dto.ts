import { ApiProperty } from '@nestjs/swagger';

import type { Role } from '../../entities/role.entity';

/**
 * A role as the API returns it (rbac doc 1.3.2): "A role representation contains `id`, `name`,
 * `description`, `createdAt`, and `updatedAt`." Built field by field, so a column added to the
 * entity later never leaks into responses by accident.
 */
export class RoleDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'editor' })
  name: string;

  @ApiProperty({ type: String, nullable: true })
  description: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt: Date;

  static from(role: Role): RoleDto {
    return {
      id: role.id,
      name: role.name,
      description: role.description,
      createdAt: role.createdAt,
      updatedAt: role.updatedAt,
    };
  }
}
