import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Wash Rep onboarding record — one row per rep, created when an approved
 * applicant activates their account. Holds the data collected per onboarding
 * step plus completion timestamps so progress is server-side and resumable.
 */
export class WashRepOnboarding1793717600000 implements MigrationInterface {
  name = 'WashRepOnboarding1793717600000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "wash_rep_onboarding" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP NOT NULL DEFAULT now(),
        "user_id" uuid NOT NULL,
        "profile_image_url" varchar(500),
        "nin_number" varchar(20),
        "nin_image_url" varchar(500),
        "guarantor_name" varchar(200),
        "guarantor_phone" varchar(30),
        "guarantor_occupation" varchar(120),
        "guarantor_relationship" varchar(120),
        "learn_completed_at" TIMESTAMP,
        "quiz_passed_at" TIMESTAMP,
        "policies_completed_at" TIMESTAMP,
        "completed_at" TIMESTAMP,
        CONSTRAINT "PK_wash_rep_onboarding" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_wash_rep_onboarding_user" ON "wash_rep_onboarding" ("user_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_wash_rep_onboarding_user"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "wash_rep_onboarding"`);
  }
}
