import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Rep operating location. Lets a wash rep set / override the location shown on
 * their dashboard (used for proximity / assignment) when GPS is unavailable.
 * Mirrors the vendor shop-location columns.
 */
export class RepOperatingLocation1793717900000 implements MigrationInterface {
  name = 'RepOperatingLocation1793717900000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "reps" ADD COLUMN IF NOT EXISTS "latitude" double precision`,
    );
    await queryRunner.query(
      `ALTER TABLE "reps" ADD COLUMN IF NOT EXISTS "longitude" double precision`,
    );
    await queryRunner.query(
      `ALTER TABLE "reps" ADD COLUMN IF NOT EXISTS "location_label" varchar(255)`,
    );
    await queryRunner.query(
      `ALTER TABLE "reps" ADD COLUMN IF NOT EXISTS "location_updated_at" timestamp with time zone`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "reps" DROP COLUMN IF EXISTS "location_updated_at"`);
    await queryRunner.query(`ALTER TABLE "reps" DROP COLUMN IF EXISTS "location_label"`);
    await queryRunner.query(`ALTER TABLE "reps" DROP COLUMN IF EXISTS "longitude"`);
    await queryRunner.query(`ALTER TABLE "reps" DROP COLUMN IF EXISTS "latitude"`);
  }
}
