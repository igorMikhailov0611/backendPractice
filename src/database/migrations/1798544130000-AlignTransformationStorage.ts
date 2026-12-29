import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Saved results follow the mentor's storage doc (update plan, step 3): its column names, its four states,
 * and an expiry time in the row instead of a constant in the code.
 *
 *   NULL, expired → not_requested     stored → available     failed → error
 *
 * A new enum type, not `ALTER TYPE … RENAME VALUE`: two old states become one, which a rename cannot do.
 * Postgres checks and converts every row, so the table is locked meanwhile.
 *
 * `down()` cannot restore everything: `expired` and "never saved" have become the same state, and an
 * `error` without a key did not exist before. All of them become NULL.
 */
export class AlignTransformationStorage1798544130000 implements MigrationInterface {
  name = 'AlignTransformationStorage1798544130000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // First everything that mentions the old enum: Postgres cannot change the type under it.
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP CONSTRAINT "CHK_transformations_storage_success"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP CONSTRAINT "CHK_transformations_storage_key"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_transformations_storage_retention"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_transformations_storage_pending"`,
    );

    await queryRunner.query(
      `ALTER TABLE "transformations" RENAME COLUMN "storage_key" TO "stored_file_key"`,
    );
    await queryRunner.query(
      `ALTER INDEX "public"."UQ_transformations_storage_key" RENAME TO "UQ_transformations_stored_file_key"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD "stored_file_until" TIMESTAMP WITH TIME ZONE, ADD "storage_error_code" character varying(64)`,
    );

    await queryRunner.query(
      `ALTER TYPE "public"."transformation_storage_status" RENAME TO "transformation_storage_status_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."transformation_storage_status" AS ENUM('not_requested', 'pending', 'available', 'error')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ALTER COLUMN "storage_status" TYPE "public"."transformation_storage_status" USING (
         CASE "storage_status"::text
           WHEN 'pending' THEN 'pending'
           WHEN 'stored' THEN 'available'
           WHEN 'failed' THEN 'error'
           ELSE 'not_requested'
         END)::"public"."transformation_storage_status"`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transformation_storage_status_old"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ALTER COLUMN "storage_status" SET DEFAULT 'not_requested', ALTER COLUMN "storage_status" SET NOT NULL`,
    );

    // 90 days: what these files were promised when they were saved, whatever the configuration says now.
    await queryRunner.query(
      `UPDATE "transformations" SET "stored_file_until" = "created_at" + interval '90 days' WHERE "storage_status" = 'available'`,
    );
    await queryRunner.query(
      `UPDATE "transformations" SET "storage_error_code" = 'storage_unavailable' WHERE "storage_status" = 'error'`,
    );

    await queryRunner.query(
      `ALTER TABLE "transformations" ADD CONSTRAINT "CHK_transformations_storage_fields" CHECK (CASE "storage_status" WHEN 'not_requested' THEN "stored_file_key" IS NULL AND "stored_file_until" IS NULL AND "storage_error_code" IS NULL WHEN 'pending' THEN "stored_file_key" IS NOT NULL AND "stored_file_until" IS NULL AND "storage_error_code" IS NULL WHEN 'available' THEN "stored_file_key" IS NOT NULL AND "stored_file_until" IS NOT NULL AND "storage_error_code" IS NULL WHEN 'error' THEN "stored_file_until" IS NULL AND "storage_error_code" IS NOT NULL ELSE false END)`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD CONSTRAINT "CHK_transformations_storage_error_code" CHECK ("storage_error_code" IS NULL OR "storage_error_code" ~ '^[a-z][a-z0-9_]{0,63}$')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD CONSTRAINT "CHK_transformations_storage_success" CHECK ("storage_status" = 'not_requested' OR "status" = 'success')`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_transformations_storage_status_until" ON "transformations" ("storage_status", "stored_file_until") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_transformations_created" ON "transformations" ("created_at") `,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_transformations_created"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_transformations_storage_status_until"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP CONSTRAINT "CHK_transformations_storage_success"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP CONSTRAINT "CHK_transformations_storage_error_code"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP CONSTRAINT "CHK_transformations_storage_fields"`,
    );

    await queryRunner.query(
      `ALTER TABLE "transformations" ALTER COLUMN "storage_status" DROP DEFAULT, ALTER COLUMN "storage_status" DROP NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."transformation_storage_status" RENAME TO "transformation_storage_status_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."transformation_storage_status" AS ENUM('pending', 'stored', 'failed', 'expired')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ALTER COLUMN "storage_status" TYPE "public"."transformation_storage_status" USING (
         CASE
           WHEN "stored_file_key" IS NULL THEN NULL
           WHEN "storage_status"::text = 'available' THEN 'stored'
           WHEN "storage_status"::text = 'error' THEN 'failed'
           ELSE 'pending'
         END)::"public"."transformation_storage_status"`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transformation_storage_status_old"`,
    );

    await queryRunner.query(
      `ALTER TABLE "transformations" DROP COLUMN "storage_error_code", DROP COLUMN "stored_file_until"`,
    );
    await queryRunner.query(
      `ALTER INDEX "public"."UQ_transformations_stored_file_key" RENAME TO "UQ_transformations_storage_key"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" RENAME COLUMN "stored_file_key" TO "storage_key"`,
    );

    await queryRunner.query(
      `CREATE INDEX "IDX_transformations_storage_pending" ON "transformations" ("completed_at") WHERE "storage_status" = 'pending'`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_transformations_storage_retention" ON "transformations" ("completed_at") WHERE "storage_key" IS NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD CONSTRAINT "CHK_transformations_storage_key" CHECK (("storage_key" IS NOT NULL) = ("storage_status" IS NOT NULL AND "storage_status" <> 'expired'))`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD CONSTRAINT "CHK_transformations_storage_success" CHECK ("storage_status" IS NULL OR "status" = 'success')`,
    );
  }
}
