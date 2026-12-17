import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Backfill the shop counterparty on guest (account-less operator) logistics legs
 * created before guest bookings started persisting it. The guest operator IS the
 * shop, and their name + phone live on the owner user (captured at /guest/verify),
 * so reconstruct the counterparty from the user record plus the leg's stored shop
 * location:
 *   - delivery (shop -> customer): the shop is the pickup, so its address and
 *     coordinates are pickup_address / pickup_latitude / pickup_longitude.
 *   - collect (customer -> shop): the shop is the drop-off, so only its
 *     coordinates are on record (the typed shop address string was never stored
 *     for collect legs); the address is left blank.
 *
 * Only guest legs with no counterparty yet are touched, so re-running is a no-op
 * and freshly-booked legs (which now set it at creation) are never overwritten.
 */
export class BackfillGuestCounterparty1793718100000 implements MigrationInterface {
  name = 'BackfillGuestCounterparty1793718100000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE "orders" o
      SET "logistics_counterparty" = jsonb_build_object(
        'name',
          CASE
            WHEN u."full_name" IS NULL
              OR btrim(u."full_name") = ''
              OR lower(btrim(u."full_name")) = 'guest'
            THEN 'Operator shop'
            ELSE btrim(u."full_name")
          END,
        'phone', COALESCE(u."phone", ''),
        'address',
          CASE WHEN o."flow" = 'logistics_delivery'
               THEN COALESCE(o."pickup_address", '')
               ELSE '' END,
        'latitude',
          CASE WHEN o."flow" = 'logistics_delivery'
               THEN o."pickup_latitude"
               ELSE o."dropoff_latitude" END,
        'longitude',
          CASE WHEN o."flow" = 'logistics_delivery'
               THEN o."pickup_longitude"
               ELSE o."dropoff_longitude" END
      )
      FROM "users" u
      WHERE o."customer_id" = u."id"
        AND o."requester_type" = 'guest'
        AND o."logistics_counterparty" IS NULL
        AND o."flow" IN ('logistics_delivery', 'logistics_collect')
    `);
  }

  public async down(): Promise<void> {
    // Data backfill: the pre-migration state was a null counterparty, but newly
    // booked guest legs now legitimately carry one too, so clearing by requester
    // type would destroy live data. Intentionally left as a no-op.
  }
}
