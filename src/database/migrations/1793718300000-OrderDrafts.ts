import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * order_drafts: a pre-submission snapshot of an order a user is still building,
 * synced so it can be resumed on any device on the same account. One row per
 * (user, flow). Distinct from the DRAFT order status (an unpaid Order row).
 */
export class OrderDrafts1793718300000 implements MigrationInterface {
  name = 'OrderDrafts1793718300000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "order_drafts" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP NOT NULL DEFAULT now(),
        "user_id" uuid NOT NULL,
        "flow_kind" character varying(20) NOT NULL,
        "payload" jsonb NOT NULL,
        "current_step" character varying(60),
        "client_updated_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        CONSTRAINT "PK_order_drafts" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_order_drafts_user_flow" UNIQUE ("user_id", "flow_kind")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_order_drafts_user_id" ON "order_drafts" ("user_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_order_drafts_user_id"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "order_drafts"`);
  }
}
