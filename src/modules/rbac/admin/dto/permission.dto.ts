import { ApiProperty } from '@nestjs/swagger';

/**
 * A permission as the API returns it (rbac doc 1.3.3): "`id`, `name`, `description`, the normalized
 * `actions`, `createdAt`, and `updatedAt`". `actions` is a sorted list of names: the mentor's doc
 * wins over the spec's "nested action objects", and action ids are an internal detail.
 */
export class PermissionDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'users' })
  name: string;

  @ApiProperty({ type: String, nullable: true })
  description: string | null;

  @ApiProperty({ type: [String], example: ['read', 'update'] })
  actions: string[];

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt: Date;
}
