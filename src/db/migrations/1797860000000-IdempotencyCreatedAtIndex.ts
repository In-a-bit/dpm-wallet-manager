import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The hourly purge selects idempotency keys by age, and without an index on `created_at` that
 * is a full scan of a table holding a day of requests. The table is bounded at 24 h, so the
 * build is short.
 */
export class IdempotencyCreatedAtIndex1797860000000 implements MigrationInterface {
  name = "IdempotencyCreatedAtIndex1797860000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idempotency_keys_created_at" ON "idempotency_keys" ("created_at")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idempotency_keys_created_at"`);
  }
}
