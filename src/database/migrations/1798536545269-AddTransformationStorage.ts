import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * File transformations, step D2: where the saved copy of a result is, and whether it is there yet.
 *
 * Both columns are nullable without a default, so Postgres only changes the table's description and
 * rewrites no rows. Existing rows get NULL / NULL = "not asked to save", which every CHECK accepts.
 *
 * `down()` forgets where saved files are. Once `save=true` works, delete those files before reverting.
 */
export class AddTransformationStorage1798536545269 implements MigrationInterface {
  name = 'AddTransformationStorage1798536545269';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."transformation_storage_status" AS ENUM('pending', 'stored', 'failed', 'expired')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD "storage_key" character varying(512), ADD "storage_status" "public"."transformation_storage_status"`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_transformations_storage_key" ON "transformations" ("storage_key") `,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD CONSTRAINT "CHK_transformations_storage_key" CHECK (("storage_key" IS NOT NULL) = ("storage_status" IS NOT NULL AND "storage_status" <> 'expired'))`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD CONSTRAINT "CHK_transformations_storage_success" CHECK ("storage_status" IS NULL OR "status" = 'success')`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP CONSTRAINT "CHK_transformations_storage_success"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP CONSTRAINT "CHK_transformations_storage_key"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."UQ_transformations_storage_key"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP COLUMN "storage_status", DROP COLUMN "storage_key"`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transformation_storage_status"`,
    );
  }
}
