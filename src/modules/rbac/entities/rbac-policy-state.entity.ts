import {
  Check,
  Column,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * Single-row table holding the policy version (spec §3 table 7, RBAC doc 1.3.6).
 * - Every RBAC write bumps `version` in the SAME transaction as the change, so a process that sees
 *   the new version is guaranteed to see the new rows too.
 * - `UPDATE … SET version = version + 1` takes a row lock, which serializes concurrent policy writes.
 * - The migration inserts the only row `(1, 0)`; the CHECK stops a second row from ever existing.
 */
@Entity({ name: 'rbac_policy_state' })
@Check('CHK_rbac_policy_state_singleton', `"id" = 1`)
@Check('CHK_rbac_policy_state_version', `"version" >= 0`)
export class RbacPolicyState {
  /** Always 1. Not generated: the row is created once by the migration. */
  @PrimaryColumn({ type: 'int' })
  id: number;

  /**
   * `pg` returns bigint as a string (JS numbers lose precision above 2^53).
   * Converted with `Number(...)` in one place only: the snapshot loader.
   */
  @Column({ type: 'bigint', default: 0 })
  version: string;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
