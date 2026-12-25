import { Column, Entity, Index } from 'typeorm';
import { ApiProperty } from '@nestjs/swagger';
import { BaseEntity } from './base.entity';

/**
 * A signed-in customer's explicit "notify me when Washermann launches here"
 * opt-in, tied to the location they tried to order from.
 *
 * Distinct from CoverageGap (an append-only demand log written automatically on
 * every out-of-coverage resolve) and WaitlistSignup (the public marketing list,
 * keyed by email with no location). This is the in-app, consented launch alert:
 * ops can both see demand and reach the people who asked to be told.
 */
@Entity('coverage_waitlist')
@Index(['userId'])
export class CoverageWaitlist extends BaseEntity {
  @ApiProperty()
  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @ApiProperty({ example: 6.6018 })
  @Column({ type: 'float' })
  latitude: number;

  @ApiProperty({ example: 3.3515 })
  @Column({ type: 'float' })
  longitude: number;

  @ApiProperty({ nullable: true })
  @Column({ name: 'address_text', type: 'varchar', length: 1000, nullable: true })
  addressText: string | null;

  @ApiProperty({
    nullable: true,
    description: 'Human area/town label if the app could infer one',
  })
  @Column({ name: 'area_label', type: 'varchar', length: 200, nullable: true })
  areaLabel: string | null;

  @ApiProperty({
    description: 'Set once the customer has been alerted that we launched here',
  })
  @Column({ type: 'boolean', default: false })
  notified: boolean;
}
