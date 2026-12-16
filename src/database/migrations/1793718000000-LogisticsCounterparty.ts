import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Off-platform vendor counterparty on customer-initiated logistics legs.
 * When a customer books logistics to/from a vendor that is not on Washermann
 * (no Vendor record), the shop's contact + location is stored here so the rep
 * and ops console can reach it. Null for platform-vendor and vendor/guest legs.
 */
export class LogisticsCounterparty1793718000000 implements MigrationInterface {
  name = 'LogisticsCounterparty1793718000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "logistics_counterparty" jsonb`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "orders" DROP COLUMN IF EXISTS "logistics_counterparty"`,
    );
  }
}
