import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

import { Permission } from './permission.entity';
import { Role } from './role.entity';

/**
 * "Role R may use permission P" (spec §3 table 4). Which actions:
 * - `all_actions = true`  → every current AND future action of P (RBAC doc 1.3.4);
 * - `all_actions = false` → exactly the rows in `grant_actions`.
 * At most one grant per (role, permission): a second one is 409.
 */
@Entity({ name: 'grants' })
@Unique('UQ_grants_role_permission', ['roleId', 'permissionId'])
// The unique constraint already serves lookups by role_id (leading column), not by permission_id.
@Index('IDX_grants_permission_id', ['permissionId'])
export class Grant {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'role_id', type: 'uuid' })
  roleId: string;

  @ManyToOne(() => Role, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'role_id' })
  role?: Role;

  @Column({ name: 'permission_id', type: 'uuid' })
  permissionId: string;

  @ManyToOne(() => Permission, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'permission_id' })
  permission?: Permission;

  @Column({ name: 'all_actions', type: 'boolean', default: false })
  allActions: boolean;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
