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
 * A named set of grants (spec §3 table 1). Users get permissions only through roles.
 * Seeded by the bootstrap: `user` and `admin`.
 */
@Entity({ name: 'roles' })
@Unique('UQ_roles_name', ['name'])
@Check('CHK_roles_name_normalized', `"name" ~ '${RBAC_NAME_PATTERN}'`)
export class Role {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: RBAC_NAME_MAX_LENGTH })
  name: string;

  /** Free text for admins. Never logged (authorization doc 1.5). `''` is stored as NULL. */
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
