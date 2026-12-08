import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Propagation, Transactional } from 'typeorm-transactional';

import { ApiException } from '@/core/http/api-exception';
import { UserStatus } from '@/modules/users/entities/user.entity';

/**
 * The shared steps of every policy write (plan B "Admin endpoints", rbac doc 1.3):
 *
 *   @Transactional()
 *   async someWrite() {
 *     const version = await writer.bumpVersion(); // 1. lock + new version
 *     …validate (400/404), write (409 on 23505)…  // 2–3.
 *     await writer.assertAdminRemains();          // 4. 409 → everything rolls back, version too
 *   }                                             // 5. commit
 *
 * Every method is MANDATORY: called outside a transaction it throws instead of taking a lock
 * that would be released immediately.
 */
@Injectable()
export class PolicyWriter {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /**
   * Row lock on the policy singleton WITHOUT a version change. For a write that may turn out to be
   * a no-op (RoleAssignment when the role `user` doesn't exist yet): it still has to be ordered
   * against the bootstrap and the other writers, but must not make every process reload for nothing.
   */
  @Transactional({ propagation: Propagation.MANDATORY })
  async lock(): Promise<void> {
    await this.dataSource.manager.query(
      'SELECT id FROM rbac_policy_state WHERE id = 1 FOR UPDATE',
    );
  }

  /**
   * `version + 1`, in the caller's transaction. The UPDATE takes the row lock itself and holds it
   * until commit: policy writes run one at a time. Returns the new version (for the audit log).
   * Processes see it only after commit, together with the rows written in the same transaction.
   */
  @Transactional({ propagation: Propagation.MANDATORY })
  async bumpVersion(): Promise<number> {
    // For UPDATE, TypeORM's Postgres driver returns `[rows, affectedRowCount]`, not just the rows.
    const [rows] = await this.dataSource.manager.query<
      [{ version: string }[], number]
    >(
      `UPDATE rbac_policy_state SET version = version + 1, updated_at = now()
       WHERE id = 1 RETURNING version`,
    );
    if (rows.length !== 1) {
      throw new Error('rbac_policy_state row is missing');
    }
    return Number(rows[0].version); // bigint → string in `pg`, see PolicyLoader.readVersion
  }

  /**
   * "An operation after which no user would still hold `rbac@manage` is forbidden" (rbac doc 1.1).
   * Runs after the write, inside its transaction, so it sees the policy as it WILL be after commit.
   * Holding `rbac@manage` = an ACTIVE user with a role whose grant on `rbac` has `all_actions`, or
   * explicitly lists `manage` (plan, "Where we depart").
   */
  @Transactional({ propagation: Propagation.MANDATORY })
  async assertAdminRemains(): Promise<void> {
    // Mirrors isAllowed(): all_actions covers only actions that still EXIST in the permission.
    // Without the EXISTS on permission_actions, `PUT /permissions/<rbac>` with `actions: ["audit"]`
    // would pass this check and leave nobody able to manage the policy (Step 9).
    const [row] = await this.dataSource.manager.query<{ ok: boolean }[]>(
      `SELECT EXISTS (
        SELECT 1
        FROM users u
        JOIN user_roles ur ON ur.user_id = u.id
        JOIN grants g ON g.role_id = ur.role_id
        JOIN permissions p ON p.id = g.permission_id
        WHERE u.status = $1
          AND p.name = $2
          AND (
            (g.all_actions AND EXISTS (
              SELECT 1
              FROM permission_actions pa
              WHERE pa.permission_id = p.id
                AND pa.name = $3
            ))
              OR EXISTS (
              SELECT 1
              FROM grant_actions ga
              JOIN permission_actions pa ON pa.id = ga.permission_action_id
              WHERE ga.grant_id = g.id
                AND pa.name = $3
            )
          )
       ) AS ok`,
      [UserStatus.Active, 'rbac', 'manage'],
    );
    if (!row?.ok) {
      throw lastAdminConflict();
    }
  }
}

const lastAdminConflict = (): ApiException =>
  new ApiException(
    HttpStatus.CONFLICT,
    'conflict',
    'The change would leave no user with rbac@manage',
  );
