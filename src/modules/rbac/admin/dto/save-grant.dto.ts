import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

import { RbacActionList } from '../../decorators/rbac-fields.decorator';

/**
 * Body of `POST /admin/rbac/grants` and `PUT /admin/rbac/grants/{grantId}` (rbac doc 1.3.4).
 * PUT is a full replacement: it may even move the grant to another role or permission.
 *
 * The DTO checks only the FORMAT. Whether the role, the permission and each action exist is a
 * database question, answered by GrantsService (404 / 400).
 */
export class SaveGrantDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  roleId: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  permissionId: string;

  @RbacActionList({ optional: true })
  actions?: string[];
}
