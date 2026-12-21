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
// Safety net for the profile name (viewing doc "Model"): 1–80 code points, NFC, no C0/DEL/C1 control chars.
// Trimming and NFC normalization happen in the profile-editing DTO; this only stops a bad write that skipped it.
// `char_length` counts code points, not bytes, so "Ёжик" is 4.
// String.raw keeps `\x00` as four characters for the Postgres regex; a plain template literal would
// turn it into a real NUL byte. The migration repeats this expression character for character.
@Check(
  'CHK_users_display_name',
  String.raw`"display_name" IS NULL OR (char_length("display_name") BETWEEN 1 AND 80 AND "display_name" IS NFC NORMALIZED AND "display_name" !~ '[\x00-\x1F\x7F-\x9F]')`,
)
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
