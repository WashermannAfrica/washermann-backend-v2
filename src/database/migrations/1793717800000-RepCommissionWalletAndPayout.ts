import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Wash-rep commission wallet + self-service payout.
 *
 * - rep_pseudo_wallets becomes a real, withdrawable wallet: add a `status`
 *   column (active | frozen). Balances now persist (the bonus-cycle reset is
 *   retired in code), so no data reset is needed here (pre-launch, no real
 *   balances).
 * - reps gains saved payout bank details (prefill for withdrawals).
 * - payout_requests supports reps as well as vendors: `beneficiary_type`
 *   discriminator, nullable `vendor_id`, new `rep_id`.
 */
export class RepCommissionWalletAndPayout1793717800000
  implements MigrationInterface
{
  name = 'RepCommissionWalletAndPayout1793717800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Rep wallet status
    await queryRunner.query(
      `ALTER TABLE "rep_pseudo_wallets" ADD COLUMN IF NOT EXISTS "status" varchar(20) NOT NULL DEFAULT 'active'`,
    );

    // Rep saved payout bank account
    await queryRunner.query(
      `ALTER TABLE "reps" ADD COLUMN IF NOT EXISTS "bank_code" varchar(20)`,
    );
    await queryRunner.query(
      `ALTER TABLE "reps" ADD COLUMN IF NOT EXISTS "account_number" varchar(20)`,
    );
    await queryRunner.query(
      `ALTER TABLE "reps" ADD COLUMN IF NOT EXISTS "account_name" varchar(255)`,
    );

    // Payout requests: support rep beneficiaries alongside vendors
    await queryRunner.query(
      `ALTER TABLE "payout_requests" ADD COLUMN IF NOT EXISTS "beneficiary_type" varchar(10) NOT NULL DEFAULT 'vendor'`,
    );
    await queryRunner.query(
      `ALTER TABLE "payout_requests" ADD COLUMN IF NOT EXISTS "rep_id" uuid`,
    );
    // Existing rows are vendor payouts (ADD COLUMN DEFAULT already backfills, but
    // be explicit for clarity / older engines).
    await queryRunner.query(
      `UPDATE "payout_requests" SET "beneficiary_type" = 'vendor' WHERE "beneficiary_type" IS NULL`,
    );
    // Vendor id is now optional (rep payouts have none).
    await queryRunner.query(
      `ALTER TABLE "payout_requests" ALTER COLUMN "vendor_id" DROP NOT NULL`,
    );
    // FK for rep payouts.
    await queryRunner.query(
      `DO $$ BEGIN
         IF NOT EXISTS (
           SELECT 1 FROM information_schema.table_constraints
           WHERE constraint_name = 'FK_payout_requests_rep_id'
         ) THEN
           ALTER TABLE "payout_requests"
             ADD CONSTRAINT "FK_payout_requests_rep_id"
             FOREIGN KEY ("rep_id") REFERENCES "reps"("id") ON DELETE SET NULL;
         END IF;
       END $$;`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "payout_requests" DROP CONSTRAINT IF EXISTS "FK_payout_requests_rep_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "payout_requests" DROP COLUMN IF EXISTS "rep_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "payout_requests" DROP COLUMN IF EXISTS "beneficiary_type"`,
    );
    // vendor_id is left nullable on down: rep payout rows (if any) would violate a
    // restored NOT NULL. Restore it manually after removing rep rows if required.

    await queryRunner.query(`ALTER TABLE "reps" DROP COLUMN IF EXISTS "account_name"`);
    await queryRunner.query(`ALTER TABLE "reps" DROP COLUMN IF EXISTS "account_number"`);
    await queryRunner.query(`ALTER TABLE "reps" DROP COLUMN IF EXISTS "bank_code"`);

    await queryRunner.query(
      `ALTER TABLE "rep_pseudo_wallets" DROP COLUMN IF EXISTS "status"`,
    );
  }
}
