import { ApiProperty } from '@nestjs/swagger';

/**
 * A grant as the API returns it (rbac doc 1.3.4): "`id`, `roleId`, `permissionId`, `allActions`,
 * `actions`, `createdAt`, and `updatedAt`". The two shapes are explicit:
 *   - all actions: `{ allActions: true,  actions: [] }`
 *   - limited:     `{ allActions: false, actions: ['read', …] }` (sorted names, never empty)
 */
export class GrantDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  roleId: string;

  @ApiProperty({ format: 'uuid' })
  permissionId: string;

  @ApiProperty({
    description: 'true = every current and future action of the permission',
  })
  allActions: boolean;

  @ApiProperty({
    type: [String],
    example: ['read', 'update'],
    description: 'Empty when allActions is true',
  })
  actions: string[];

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt: Date;
}
