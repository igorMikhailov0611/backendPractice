import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * File transformations, step D5: the retention job reads the oldest saved files. Partial: most
 * conversions are never saved, and a row leaves the index when its file is deleted.
 */
export class AddTransformationRetentionIndex1798538935285 implements MigrationInterface {
  name = 'AddTransformationRetentionIndex1798538935285';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX "IDX_transformations_storage_retention" ON "transformations" ("completed_at") WHERE "storage_key" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_transformations_storage_retention"`,
    );
  }
}
