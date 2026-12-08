import {
  RbacActionList,
  RbacDescription,
  RbacName,
} from '../../decorators/rbac-fields.decorator';

/**
 * Body of `POST /admin/rbac/permissions` and `PUT /admin/rbac/permissions/{permissionId}`
 * (rbac doc 1.3.3). PUT is a full replacement: `actions` becomes THE action set, and a missing
 * `description` clears it.
 */
export class SavePermissionDto {
  @RbacName('users')
  name: string;

  @RbacDescription()
  description?: string | null;

  @RbacActionList()
  actions: string[];
}
