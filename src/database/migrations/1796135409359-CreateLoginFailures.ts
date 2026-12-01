import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateLoginFailures1796135409359 implements MigrationInterface {
  name = 'CreateLoginFailures1796135409359';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "login_failures" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "email_hash" character(64) NOT NULL, "ip" inet NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "CHK_login_failures_email_hash" CHECK ("email_hash" ~ '^[0-9a-f]{64}$'), CONSTRAINT "PK_8211e8ec810fd7f976b98ce97a0" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_login_failures_email_hash_ip_created_at" ON "login_failures" ("email_hash", "ip", "created_at") `,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_login_failures_email_hash_ip_created_at"`,
    );
    await queryRunner.query(`DROP TABLE "login_failures"`);
  }
}
