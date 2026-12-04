import {
  Check,
  Column,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

import { Permission } from './permission.entity';
import { RBAC_NAME_MAX_LENGTH, RBAC_NAME_PATTERN } from './rbac-name';

/**
 * One action of a permission, e.g. `users` → `read_any` (spec §3 table 3).
 * Has its own uuid so `grant_actions` can reference it with a RESTRICT FK: an action that an
 * explicit grant still uses cannot be removed from the permission.
 */
@Entity({ name: 'permission_actions' })
@Unique('UQ_permission_actions_permission_name', ['permissionId', 'name'])
@Check(
  'CHK_permission_actions_name_normalized',
  `"name" ~ '${RBAC_NAME_PATTERN}'`,
)
export class PermissionAction {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** No separate index: it is the leading column of the unique constraint above. */
  @Column({ name: 'permission_id', type: 'uuid' })
  permissionId: string;

  /** Deleting a permission deletes its actions. */
  @ManyToOne(() => Permission, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'permission_id' })
  permission?: Permission;

  @Column({ type: 'varchar', length: RBAC_NAME_MAX_LENGTH })
  name: string;
}
