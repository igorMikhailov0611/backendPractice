import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds `blocked`, `deleting`, `deleted` to the `user_status` enum (auth plan A5 / step 3).
 *
 * Hand-written instead of `migration:generate`: TypeORM would rename the type, create a new one and
 * re-cast the `users.status` column (a table rewrite). `ADD VALUE` is a catalog-only change.
 * `IF NOT EXISTS` makes `up` safe to re-run against a DB that already has a value.
 */
export class AddUserStatuses1796048296000 implements MigrationInterface {
  name = 'AddUserStatuses1796048296000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."user_status" ADD VALUE IF NOT EXISTS 'blocked'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."user_status" ADD VALUE IF NOT EXISTS 'deleting'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."user_status" ADD VALUE IF NOT EXISTS 'deleted'`,
    );
  }

  /**
   * Postgres has no `ALTER TYPE … DROP VALUE`, so the type is rebuilt with only the old values.
   * The cast `status::text::user_status` fails if any row still holds a removed value.
   */
  public async down(queryRunner: QueryRunner): Promise<void> {
    const rows = (await queryRunner.query(
      `SELECT count(*) as count FROM "users" WHERE "status" IN ('blocked', 'deleting', 'deleted')`,
    )) as { count: string }[];

    if (Number(rows[0].count) > 0) {
      throw new Error(
        `Cannot revert migration because ${rows[0].count} users have a status that would be removed.`,
      );
    }

    await queryRunner.query(
      `ALTER TYPE "public"."user_status" RENAME TO "user_status_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."user_status" AS ENUM('pending', 'active')`,
    );
    // The DEFAULT is bound to the old type, so drop it before the cast and restore it after.
    await queryRunner.query(
      `ALTER TABLE "users" ALTER COLUMN "status" DROP DEFAULT`,
    );
    await queryRunner.query(
      `ALTER TABLE "users" ALTER COLUMN "status" TYPE "public"."user_status" USING "status"::text::"public"."user_status"`,
    );
    await queryRunner.query(
      `ALTER TABLE "users" ALTER COLUMN "status" SET DEFAULT 'pending'`,
    );
    await queryRunner.query(`DROP TYPE "public"."user_status_old"`);
  }
}
