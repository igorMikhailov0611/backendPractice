import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * Lifecycle of an account.
 * - `pending`:  registered with email confirmation ON, not confirmed yet. The email is already taken.
 * - `active`:   can log in. The ONLY status that can — auth code always checks `status !== UserStatus.Active`
 *               rather than listing the bad ones, so a status added later is denied by default.
 * - `blocked`:  disabled by an admin.
 * - `deleting`: account deletion in progress.
 * - `deleted`:  soft-deleted; the row stays so the email stays reserved.
 * Added by migration AddUserStatuses (Postgres enum values can only be appended, not removed).
 */
export enum UserStatus {
  Pending = 'pending',
  Active = 'active',
  Blocked = 'blocked',
  Deleting = 'deleting',
  Deleted = 'deleted',
}

@Entity({ name: 'users' })
// Safety net in the database: the DTO normalizes emails, but if any code path ever forgets,
// `User@Example.com` must not slip in next to `user@example.com` and bypass the unique index.
@Check('CHK_users_email_normalized', `"email" = lower(btrim("email"))`)
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 255, unique: true })
  email: string;

  /** Argon2id hash string: algorithm, parameters, salt and hash in one value. Never the raw password. */
  @Column({ name: 'password_hash', type: 'text' })
  passwordHash: string;

  @Column({
    type: 'enum',
    enum: UserStatus,
    enumName: 'user_status',
    default: UserStatus.Pending,
  })
  status: UserStatus;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
