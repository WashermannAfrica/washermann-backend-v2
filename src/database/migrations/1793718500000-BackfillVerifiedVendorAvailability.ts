import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Make already-verified washermen visible to customers.
 *
 * `is_available` defaults to false and was only ever flipped on by a toggle
 * buried in the vendor app's profile screen, so verified washermen stayed
 * invisible to the customer browse (which requires is_available = true). The
 * policy is now that verifying a washerman makes them available; this backfills
 * the washermen verified before that change. A washerman can still go offline
 * from their own app afterwards.
 *
 * Only touches verified vendors that are currently unavailable, so it is safe to
 * re-run and never overrides a vendor who was deliberately set offline after
 * this ran.
 */
export class BackfillVerifiedVendorAvailability1793718500000
  implements MigrationInterface
{
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE "vendors"
      SET "is_available" = true
      WHERE "verification_status" = 'verified'
        AND "is_available" = false
    `);
  }

  public async down(): Promise<void> {
    // No safe inverse: we cannot tell which vendors this set available from
    // those already available. Leaving availability as-is is correct.
  }
}
