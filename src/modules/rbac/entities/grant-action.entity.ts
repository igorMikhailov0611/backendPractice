import { Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';

import { Grant } from './grant.entity';
import { PermissionAction } from './permission-action.entity';

/**
 * Junction table: the explicit actions of a grant with `all_actions = false` (spec §3 table 5).
 * No surrogate id and no other columns — the pair IS the fact (BCNF, RBAC doc "Model").
 */
@Entity({ name: 'grant_actions' })
// The composite PK covers lookups by grant_id; this one serves "is this action still used?"
// and the RESTRICT check when an action is deleted.
@Index('IDX_grant_actions_permission_action_id', ['permissionActionId'])
export class GrantAction {
  @PrimaryColumn({ name: 'grant_id', type: 'uuid' })
  grantId: string;

  @PrimaryColumn({ name: 'permission_action_id', type: 'uuid' })
  permissionActionId: string;

  /** Deleting a grant deletes its action links. */
  @ManyToOne(() => Grant, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'grant_id' })
  grant?: Grant;

  /** RESTRICT: an action still listed in a grant cannot disappear silently (service answers 409 first). */
  @ManyToOne(() => PermissionAction, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'permission_action_id' })
  permissionAction?: PermissionAction;
}
