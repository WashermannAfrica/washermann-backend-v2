import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * coverage_waitlist: a signed-in customer's explicit "notify me when Washermann
 * launches here" opt-in, tied to the location they tried to order from. Distinct
 * from coverage_gaps (automatic demand log) and waitlist_signups (marketing list).
 */
export class CoverageWaitlist1793718200000 implements MigrationInterface {
  name = 'CoverageWaitlist1793718200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "coverage_waitlist" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP NOT NULL DEFAULT now(),
        "user_id" uuid NOT NULL,
        "latitude" double precision NOT NULL,
        "longitude" double precision NOT NULL,
        "address_text" character varying(1000),
        "area_label" character varying(200),
        "notified" boolean NOT NULL DEFAULT false,
        CONSTRAINT "PK_coverage_waitlist" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_coverage_waitlist_user_id" ON "coverage_waitlist" ("user_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_coverage_waitlist_user_id"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "coverage_waitlist"`);
  }
}
