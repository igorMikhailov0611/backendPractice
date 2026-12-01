import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * One failed login check (unknown email, wrong password or inactive user) for an (email, IP) pair.
 * Backs the "≤ 5 failed checks per email + IP in 15 minutes" limit (mentor 1.6, plan A5).
 *
 * No FK to users: the email may not belong to any account, and that must not be visible here either.
 */
@Entity({ name: 'login_failures' })
// Serves the window count: equality on (email_hash, ip), then a range on created_at,
// all inside one index, so Postgres never reads rows for other pairs.
@Index('IDX_login_failures_email_hash_ip_created_at', [
  'emailHash',
  'ip',
  'createdAt',
])
@Check('CHK_login_failures_email_hash', `"email_hash" ~ '^[0-9a-f]{64}$'`)
export class LoginFailure {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** HMAC-SHA256(normalized email, AUDIT_EMAIL_HMAC_KEY) as hex. Never the raw email. */
  @Column({ name: 'email_hash', type: 'char', length: 64 })
  emailHash: string;

  /** `inet` validates the address and stores IPv4 and IPv6 compactly. */
  @Column({ type: 'inet' })
  ip: string;

  /** Set by Postgres (`DEFAULT now()`), so the insert and the window query use the same clock. */
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
