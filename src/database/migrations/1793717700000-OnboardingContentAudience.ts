import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Scope onboarding content (tutorial steps + assessment questions) by audience
 * so Wash Reps and Sales Reps get their own sets from the same tables. Existing
 * rows default to 'sales_rep'.
 */
export class OnboardingContentAudience1793717700000 implements MigrationInterface {
  name = 'OnboardingContentAudience1793717700000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "tutorial_steps" ADD COLUMN IF NOT EXISTS "audience" varchar(16) NOT NULL DEFAULT 'sales_rep'`,
    );
    await queryRunner.query(
      `ALTER TABLE "assessment_questions" ADD COLUMN IF NOT EXISTS "audience" varchar(16) NOT NULL DEFAULT 'sales_rep'`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_tutorial_steps_audience" ON "tutorial_steps" ("audience")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_assessment_questions_audience" ON "assessment_questions" ("audience")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_assessment_questions_audience"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_tutorial_steps_audience"`);
    await queryRunner.query(`ALTER TABLE "assessment_questions" DROP COLUMN IF EXISTS "audience"`);
    await queryRunner.query(`ALTER TABLE "tutorial_steps" DROP COLUMN IF EXISTS "audience"`);
  }
}
