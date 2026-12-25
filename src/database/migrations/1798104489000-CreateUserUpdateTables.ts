import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * User update, step A1: `email_change_challenges` + `storage_cleanup_jobs` (update doc "Model",
 * plan Phase A "Schema").
 *
 * Hand-written (Docker was down, so `migration:generate` could not diff against a DB), in the exact
 * SQL shape the generator emits. Every constraint and index has an explicit name in the entities,
 * so a later `migration:generate` should report no changes; run it once to confirm.
 *
 * Enums get their own type names (`email_change_challenge_method`, not the login one): each table's
 * enum can then evolve, or be dropped by `down()`, without touching another feature's type.
 */
export class CreateUserUpdateTables1798104489000 implements MigrationInterface {
  name = 'CreateUserUpdateTables1798104489000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // --- email_change_challenges -------------------------------------------------------------
    await queryRunner.query(
      `CREATE TYPE "public"."email_change_challenge_method" AS ENUM('otp', 'magic_link')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."email_change_consumed_reason" AS ENUM('confirmed', 'replaced', 'attempts_exhausted', 'email_conflict', 'admin_override', 'user_inactive')`,
    );
    await queryRunner.query(
      `CREATE TABLE "email_change_challenges" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "user_id" uuid NOT NULL, "new_email" character varying(255) NOT NULL, "method" "public"."email_change_challenge_method" NOT NULL, "secret_hash" character(64) NOT NULL, "last_sent_at" TIMESTAMP WITH TIME ZONE NOT NULL, "attempts" integer NOT NULL DEFAULT '0', "consumed_at" TIMESTAMP WITH TIME ZONE, "consumed_reason" "public"."email_change_consumed_reason", "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "CHK_email_change_challenges_new_email_normalized" CHECK ("new_email" = lower(btrim("new_email"))), CONSTRAINT "CHK_email_change_challenges_consumed_pair" CHECK (("consumed_at" IS NULL) = ("consumed_reason" IS NULL)), CONSTRAINT "CHK_email_change_challenges_secret_hash" CHECK ("secret_hash" ~ '^[0-9a-f]{64}$'), CONSTRAINT "CHK_email_change_challenges_attempts" CHECK ("attempts" BETWEEN 0 AND 5), CONSTRAINT "PK_email_change_challenges" PRIMARY KEY ("id"))`,
    );
    // At most one LIVE challenge per user; consumed rows don't count (update doc 1.6).
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_email_change_challenges_live_user" ON "email_change_challenges" ("user_id") WHERE "consumed_at" IS NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "email_change_challenges" ADD CONSTRAINT "FK_email_change_challenges_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );

    // --- storage_cleanup_jobs ----------------------------------------------------------------
    await queryRunner.query(
      `CREATE TYPE "public"."storage_cleanup_reason" AS ENUM('photo_replaced', 'photo_cleared', 'orphan_upload')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."storage_cleanup_status" AS ENUM('queued', 'succeeded', 'failed')`,
    );
    await queryRunner.query(
      `CREATE TABLE "storage_cleanup_jobs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "object_key" character varying(512) NOT NULL, "reason" "public"."storage_cleanup_reason" NOT NULL, "status" "public"."storage_cleanup_status" NOT NULL DEFAULT 'queued', "attempts" integer NOT NULL DEFAULT '0', "next_attempt_at" TIMESTAMP WITH TIME ZONE DEFAULT now(), "last_error_code" character varying(64), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "CHK_storage_cleanup_jobs_next_attempt" CHECK (("status" = 'queued') = ("next_attempt_at" IS NOT NULL)), CONSTRAINT "CHK_storage_cleanup_jobs_error_code" CHECK ("last_error_code" IS NULL OR "last_error_code" ~ '^[a-z][a-z0-9_]{0,63}$'), CONSTRAINT "CHK_storage_cleanup_jobs_attempts" CHECK ("attempts" BETWEEN 0 AND 5), CONSTRAINT "PK_storage_cleanup_jobs" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_storage_cleanup_jobs_object_key" ON "storage_cleanup_jobs" ("object_key") `,
    );
    // The worker's claim query reads only queued rows (plan Phase A "Workers").
    await queryRunner.query(
      `CREATE INDEX "IDX_storage_cleanup_jobs_due" ON "storage_cleanup_jobs" ("next_attempt_at") WHERE "status" = 'queued'`,
    );
  }

  /** Reverse order of `up`. Dropping the tables discards pending challenges and queued cleanups. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_storage_cleanup_jobs_due"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."UQ_storage_cleanup_jobs_object_key"`,
    );
    await queryRunner.query(`DROP TABLE "storage_cleanup_jobs"`);
    await queryRunner.query(`DROP TYPE "public"."storage_cleanup_status"`);
    await queryRunner.query(`DROP TYPE "public"."storage_cleanup_reason"`);

    await queryRunner.query(
      `ALTER TABLE "email_change_challenges" DROP CONSTRAINT "FK_email_change_challenges_user"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."UQ_email_change_challenges_live_user"`,
    );
    await queryRunner.query(`DROP TABLE "email_change_challenges"`);
    await queryRunner.query(
      `DROP TYPE "public"."email_change_consumed_reason"`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."email_change_challenge_method"`,
    );
  }
}
