import { Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';

import { User } from '@/modules/users/entities/user.entity';

import { Role } from './role.entity';

/**
 * Junction table: which roles a user holds (spec §3 table 6). Roles combine as a union.
 * Roles are read from here on every authorization (via the snapshot), never from the JWT.
 */
@Entity({ name: 'user_roles' })
// The composite PK covers lookups by user_id; this one serves "does anyone still hold this role?".
@Index('IDX_user_roles_role_id', ['roleId'])
export class UserRole {
  @PrimaryColumn({ name: 'user_id', type: 'uuid' })
  userId: string;

  @PrimaryColumn({ name: 'role_id', type: 'uuid' })
  roleId: string;

  /** Deleting a user drops their role links. */
  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user?: User;

  /** RESTRICT: a role still held by someone cannot be deleted (service answers 409 first). */
  @ManyToOne(() => Role, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'role_id' })
  role?: Role;
}
