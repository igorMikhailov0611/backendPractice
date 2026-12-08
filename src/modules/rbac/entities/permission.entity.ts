import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

import {
  RBAC_DESCRIPTION_MAX_LENGTH,
  RBAC_NAME_MAX_LENGTH,
  RBAC_NAME_PATTERN,
} from './rbac-name';

/**
 * A protected resource kind, e.g. `users` or `rbac` (spec §3 table 2).
 * Its actions live in `permission_actions`; a route asks for the pair `permission@action`.
 */
@Entity({ name: 'permissions' })
@Unique('UQ_permissions_name', ['name'])
@Check('CHK_permissions_name_normalized', `"name" ~ '${RBAC_NAME_PATTERN}'`)
export class Permission {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: RBAC_NAME_MAX_LENGTH })
  name: string;

  @Column({
    type: 'varchar',
    length: RBAC_DESCRIPTION_MAX_LENGTH,
    nullable: true,
  })
  description: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
