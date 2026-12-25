import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds an optional manual area override to an address. When set, this area is
 * used to find vendors for orders from the address; when null, the area is
 * resolved from the address coordinates at read time.
 */
export class AddressAreaId1793718400000 implements MigrationInterface {
  name = 'AddressAreaId1793718400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "addresses"
        ADD COLUMN "area_id" uuid NULL
    `);

    await queryRunner.query(`
      ALTER TABLE "addresses"
        ADD CONSTRAINT "FK_addresses_area"
        FOREIGN KEY ("area_id") REFERENCES "areas" ("id") ON DELETE SET NULL
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_addresses_area_id" ON "addresses" ("area_id")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_addresses_area_id"`);
    await queryRunner.query(
      `ALTER TABLE "addresses" DROP CONSTRAINT IF EXISTS "FK_addresses_area"`,
    );
    await queryRunner.query(
      `ALTER TABLE "addresses" DROP COLUMN IF EXISTS "area_id"`,
    );
  }
}
