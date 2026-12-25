import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * User listing, step C1 (listing doc "Model", plan "Schema"): indexes only, no new columns or tables.
 *
 * Hand-written: `migration:generate` can't express `text_pattern_ops` or an expression index. The entity
 * declares all five names (the last two with `synchronize: false`), so a later generate leaves them alone.
 *
 * - (created_at, id)          → default sort + composite cursor `(created_at, id) < (:a, :b)`
 * - (status, created_at, id)  → `status = :s` + sort by createdAt
 * - (status, id, created_at)  → `status = :s` + sort by id (sort by id alone uses the PK)
 * - email text_pattern_ops    → `email LIKE 'abc%'`; the existing UNIQUE index follows the DB collation,
 *                               which a locale-aware LIKE prefix can't use as a range
 * - lower(normalize(display_name, NFC)) text_pattern_ops, partial → name prefix; the query must repeat
 *                               this expression character for character, or the planner won't match it
 *
 * Plain CREATE INDEX (not CONCURRENTLY): it locks writes to `users` while it builds, which is fine for a
 * small table. CONCURRENTLY can't run inside the migration transaction.
 */
export class AddUserListIndexes1798200000000 implements MigrationInterface {
  name = 'AddUserListIndexes1798200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX "users_list_created_id_idx" ON "users" ("created_at", "id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "users_list_status_created_id_idx" ON "users" ("status", "created_at", "id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "users_list_status_id_created_idx" ON "users" ("status", "id", "created_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "users_list_email_prefix_idx" ON "users" ("email" text_pattern_ops)`,
    );
    // NFC inside lower(): first fix one encoding of "é" (1 vs 2 code points), then fold case, as the DTO does.
    await queryRunner.query(
      `CREATE INDEX "users_list_name_prefix_idx" ON "users" ((lower(normalize("display_name", NFC))) text_pattern_ops) WHERE "display_name" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."users_list_name_prefix_idx"`);
    await queryRunner.query(
      `DROP INDEX "public"."users_list_email_prefix_idx"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."users_list_status_id_created_idx"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."users_list_status_created_id_idx"`,
    );
    await queryRunner.query(`DROP INDEX "public"."users_list_created_id_idx"`);
  }
}
