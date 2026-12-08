import {
  RbacDescription,
  RbacName,
} from '../../decorators/rbac-fields.decorator';

/**
 * Body of `POST /admin/rbac/roles` and `PUT /admin/rbac/roles/{roleId}` (rbac doc 1.3.2).
 * One DTO for both: PUT is a FULL replacement, so it takes exactly what POST takes, and a missing
 * `description` on PUT clears it (→ null) instead of keeping the old value.
 */
export class SaveRoleDto {
  @RbacName()
  name: string;

  @RbacDescription()
  description?: string | null;
}
