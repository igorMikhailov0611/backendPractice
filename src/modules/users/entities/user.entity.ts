import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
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
 * - `deleted`:  anonymized: tombstone email, no hash/name/photo. The row stays for referential integrity.
 * Added by migration AddUserStatuses (Postgres enum values can only be appended, not removed).
 */
export enum UserStatus {
  Pending = 'pending',
  Active = 'active',
  Blocked = 'blocked',
  Deleting = 'deleting',
  Deleted = 'deleted',
}

/**
 * `deleting` or `deleted`: the account is (being) erased. Used to keep such a user's id and email
 * hash out of the login audit (deletion doc 1.5, applied to login), and to refuse giving them roles.
 */
export const isUnderDeletion = (
  status: UserStatus | null | undefined,
): boolean => status === UserStatus.Deleting || status === UserStatus.Deleted;

@Entity({ name: 'users' })
// User listing (listing doc "Model"): keyset indexes for GET /admin/users. Created by the hand-written
// migration AddUserListIndexes. They are declared here so that `migration:generate` doesn't drop them as unknown.
@Index('users_list_created_id_idx', ['createdAt', 'id'])
@Index('users_list_status_created_id_idx', ['status', 'createdAt', 'id'])
@Index('users_list_status_id_created_idx', ['status', 'id', 'createdAt'])
// TypeORM can't express an operator class (`text_pattern_ops`) or an expression index. With
// `synchronize: false` the schema diff ignores both indexes, and the migration alone owns their SQL.
@Index('users_list_email_prefix_idx', { synchronize: false })
@Index('users_list_name_prefix_idx', { synchronize: false })
// Safety net in the database: the DTO normalizes emails, but if any code path ever forgets,
// `User@Example.com` must not slip in next to `user@example.com` and bypass the unique index.
@Check('CHK_users_email_normalized', `"email" = lower(btrim("email"))`)
// Safety net for the profile name (viewing doc "Model"): 1–80 code points, NFC, no C0/DEL/C1 control chars.
// Trimming and NFC normalization happen in the profile-editing DTO; this only stops a bad write that skipped it.
// `char_length` counts code points, not bytes, so "Ёжик" is 4.
// String.raw keeps `\x00` as four characters for the Postgres regex; a plain template literal would
// turn it into a real NUL byte. The migration repeats this expression character for character.
@Check(
  'CHK_users_display_name',
  String.raw`"display_name" IS NULL OR (char_length("display_name") BETWEEN 1 AND 80 AND "display_name" IS NFC NORMALIZED AND "display_name" !~ '[\x00-\x1F\x7F-\x9F]')`,
)
// Deletion doc 1.3.6: `password_hash` may be null ONLY on an anonymized row, and an anonymized row
// carries no name and no photo. Every other status keeps a real hash.
@Check(
  'CHK_users_password_hash',
  `"password_hash" IS NOT NULL OR ("status" = 'deleted' AND "display_name" IS NULL AND "photo_key" IS NULL)`,
)
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 255, unique: true })
  email: string;

  /**
   * Argon2id hash string: algorithm, parameters, salt and hash in one value. Never the raw password.
   * `null` only after the final anonymization (`deleted`, CHK_users_password_hash).
   */
  @Column({ name: 'password_hash', type: 'text', nullable: true })
  passwordHash: string | null;

  @Column({
    type: 'enum',
    enum: UserStatus,
    enumName: 'user_status',
    default: UserStatus.Pending,
  })
  status: UserStatus;

  /**
   * Public name shown in the profile, or `null` when not set.
   * varchar(320), not (80): the 80-code-point rule lives in CHK_users_display_name, so a too-long value
   * fails with a named constraint instead of a generic "value too long" error.
   */
  @Column({
    name: 'display_name',
    type: 'varchar',
    length: 320,
    nullable: true,
  })
  displayName: string | null;

  /**
   * Opaque key of the normalized photo in storage, or `null` when there is no photo.
   * Internal only: never returned, never logged. `photoUrl` is computed from `id` + config, not stored (BCNF).
   * UNIQUE so two profiles cannot point at one managed object; Postgres allows many NULLs under UNIQUE.
   */
  @Column({
    name: 'photo_key',
    type: 'varchar',
    length: 512,
    nullable: true,
    unique: true,
  })
  photoKey: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
