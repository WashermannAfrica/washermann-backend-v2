import { Column, Entity, Index } from 'typeorm';
import { ApiProperty } from '@nestjs/swagger';
import { BaseEntity } from './base.entity';

/**
 * Per-rep onboarding record, created when an approved Wash Rep applicant
 * activates their account (sets a password). Holds the data collected in each
 * onboarding step plus completion timestamps, so progress is server-side and
 * resumes on any device.
 */
@Entity('wash_rep_onboarding')
export class WashRepOnboarding extends BaseEntity {
  @ApiProperty()
  @Index({ unique: true })
  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  // ─── Profile photo ───────────────────────────────────────────────────────
  @Column({ name: 'profile_image_url', type: 'varchar', length: 500, nullable: true })
  profileImageUrl: string | null;

  // ─── Identity (NIN) ──────────────────────────────────────────────────────
  @Column({ name: 'nin_number', type: 'varchar', length: 20, nullable: true })
  ninNumber: string | null;

  @Column({ name: 'nin_image_url', type: 'varchar', length: 500, nullable: true })
  ninImageUrl: string | null;

  // ─── Guarantor ───────────────────────────────────────────────────────────
  @Column({ name: 'guarantor_name', type: 'varchar', length: 200, nullable: true })
  guarantorName: string | null;

  @Column({ name: 'guarantor_phone', type: 'varchar', length: 30, nullable: true })
  guarantorPhone: string | null;

  @Column({ name: 'guarantor_occupation', type: 'varchar', length: 120, nullable: true })
  guarantorOccupation: string | null;

  @Column({ name: 'guarantor_relationship', type: 'varchar', length: 120, nullable: true })
  guarantorRelationship: string | null;

  // ─── Learn / Quiz / Policies (Phase 2) ───────────────────────────────────
  @Column({ name: 'learn_completed_at', type: 'timestamp', nullable: true })
  learnCompletedAt: Date | null;

  @Column({ name: 'quiz_passed_at', type: 'timestamp', nullable: true })
  quizPassedAt: Date | null;

  @Column({ name: 'policies_completed_at', type: 'timestamp', nullable: true })
  policiesCompletedAt: Date | null;

  // ─── Whole journey ───────────────────────────────────────────────────────
  @Column({ name: 'completed_at', type: 'timestamp', nullable: true })
  completedAt: Date | null;
}
