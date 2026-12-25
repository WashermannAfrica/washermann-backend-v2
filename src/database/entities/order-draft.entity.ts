import { Column, Entity, Index, Unique } from 'typeorm';
import { ApiProperty } from '@nestjs/swagger';
import { BaseEntity } from './base.entity';

export type OrderDraftFlow = 'wash' | 'logistics';

/**
 * A pre-submission snapshot of an order a user is still building, synced to the
 * server so it can be resumed on any device on the same account.
 *
 * Distinct from the DRAFT *order status* (an actual Order row created but not
 * yet paid). This never becomes an Order until the user completes and places it;
 * it is cleared on placement or explicit discard.
 *
 * One draft per (user, flow): starting or continuing a wash/logistics order
 * updates its single row. Last-write-wins across devices via clientUpdatedAt.
 */
@Entity('order_drafts')
@Unique('UQ_order_drafts_user_flow', ['userId', 'flowKind'])
@Index(['userId'])
export class OrderDraft extends BaseEntity {
  @ApiProperty()
  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @ApiProperty({ enum: ['wash', 'logistics'] })
  @Column({ name: 'flow_kind', type: 'varchar', length: 20 })
  flowKind: OrderDraftFlow;

  @ApiProperty({ description: 'The in-progress order snapshot (client-shaped).' })
  @Column({ type: 'jsonb' })
  payload: Record<string, unknown>;

  @ApiProperty({
    nullable: true,
    description: 'Where the user left off, for the resume summary.',
  })
  @Column({ name: 'current_step', type: 'varchar', length: 60, nullable: true })
  currentStep: string | null;

  @ApiProperty({
    description:
      'Device wall-clock when this snapshot was taken; used for last-write-wins.',
  })
  @Column({ name: 'client_updated_at', type: 'timestamptz' })
  clientUpdatedAt: Date;
}
