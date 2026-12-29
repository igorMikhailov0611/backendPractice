import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * File transformations, step D3: the uploader looks for old `pending` rows every 15 seconds. A partial
 * index holds only the rows still waiting, so it stays tiny however long the history gets.
 */
export class AddTransformationPendingIndex1798537118709 implements MigrationInterface {
  name = 'AddTransformationPendingIndex1798537118709';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX "IDX_transformations_storage_pending" ON "transformations" ("completed_at") WHERE "storage_status" = 'pending'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_transformations_storage_pending"`,
    );
  }
}
