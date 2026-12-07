import { Column, Entity, JoinColumn, OneToOne } from 'typeorm';
import { ApiProperty } from '@nestjs/swagger';
import { BaseEntity } from './base.entity';
import { Rep } from './rep.entity';
import { BigIntTransformer } from '../../common/transformers/column.transformers';

/**
 * Real, withdrawable commission earnings wallet for a wash rep.
 *
 * Credited per order on completion (`repShareWP`, the wash-rep commission baked
 * into the order price) plus any transport comp (`REP_TRANSPORT`). Debited on
 * payout request (Paystack transfer), mirroring `VendorEarningsWallet`.
 *
 * NOTE: the table name is kept as `rep_pseudo_wallets` for migration safety.
 * Historically this was an internal ops accrual that was zeroed each bonus
 * cycle; under the commission model the balance now PERSISTS until withdrawn.
 *
 * balance: current withdrawable WashPoints (never negative)
 * totalEarned: all-time WP earned, never decremented
 * status: 'active' | 'frozen' — a frozen wallet blocks credits and payouts
 */
@Entity('rep_pseudo_wallets')
export class RepPseudoWallet extends BaseEntity {
  @ApiProperty()
  @Column({ name: 'rep_id', type: 'uuid', unique: true })
  repId: string;

  @ApiProperty({ description: 'Current withdrawable WashPoints balance — never negative' })
  @Column({
    type: 'bigint',
    default: 0,
    transformer: BigIntTransformer,
  })
  balance: number;

  @ApiProperty({ description: 'All-time WashPoints earned — never reset' })
  @Column({
    name: 'total_earned',
    type: 'bigint',
    default: 0,
    transformer: BigIntTransformer,
  })
  totalEarned: number;

  @ApiProperty({ enum: ['active', 'frozen'] })
  @Column({ type: 'varchar', length: 20, default: 'active' })
  status: 'active' | 'frozen';

  @ApiProperty({ nullable: true, description: 'Legacy: start of the (retired) bonus cycle' })
  @Column({ name: 'cycle_started_at', type: 'timestamp with time zone', nullable: true })
  cycleStartedAt: Date | null;

  // ─── Relations ───────────────────────────────────────────────────────────────
  @OneToOne(() => Rep, { eager: false })
  @JoinColumn({ name: 'rep_id' })
  rep: Rep;
}
