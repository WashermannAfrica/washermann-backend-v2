import { Column, Entity, JoinColumn, ManyToOne } from 'typeorm';
import { ApiProperty } from '@nestjs/swagger';
import { BaseEntity } from './base.entity';
import { Vendor } from './vendor.entity';
import { Rep } from './rep.entity';
import { PayoutStatus } from '../../common/enums/payout-status.enum';
import { BigIntTransformer, DecimalTransformer } from '../../common/transformers/column.transformers';

export type PayoutBeneficiaryType = 'vendor' | 'rep';

/**
 * Payout request for a vendor OR a wash rep.
 *
 * Flow: pending → processing → completed | failed (with hold/release in between).
 *
 * Exactly one of `vendorId` / `repId` is set, selected by `beneficiaryType`.
 * Naira amount is calculated at request time using the payout rate, which is
 * snapshotted so future rate changes don't affect pending requests.
 */
@Entity('payout_requests')
export class PayoutRequest extends BaseEntity {
  @ApiProperty({ enum: ['vendor', 'rep'], description: 'Who is being paid' })
  @Column({ name: 'beneficiary_type', type: 'varchar', length: 10, default: 'vendor' })
  beneficiaryType: PayoutBeneficiaryType;

  @ApiProperty({ nullable: true, description: 'Set when beneficiaryType = vendor' })
  @Column({ name: 'vendor_id', type: 'uuid', nullable: true })
  vendorId: string | null;

  @ApiProperty({ nullable: true, description: 'Set when beneficiaryType = rep' })
  @Column({ name: 'rep_id', type: 'uuid', nullable: true })
  repId: string | null;

  @ApiProperty({ description: 'WashPoints amount to payout' })
  @Column({
    name: 'amount_wp',
    type: 'bigint',
    transformer: BigIntTransformer,
  })
  amountWP: number;

  @ApiProperty({ description: 'Naira equivalent calculated at request time' })
  @Column({
    name: 'naira_amount',
    type: 'decimal',
    precision: 15,
    scale: 2,
    transformer: DecimalTransformer,
  })
  nairaAmount: number;

  @ApiProperty({ description: 'Payout rate (Naira/WP) snapshotted at request time' })
  @Column({
    name: 'payout_rate_snapshot',
    type: 'decimal',
    precision: 10,
    scale: 4,
    transformer: DecimalTransformer,
  })
  payoutRateSnapshot: number;

  @ApiProperty({ example: '044' })
  @Column({ name: 'bank_code', type: 'varchar', length: 20 })
  bankCode: string;

  @ApiProperty({ example: '0123456789' })
  @Column({ name: 'account_number', type: 'varchar', length: 20 })
  accountNumber: string;

  @ApiProperty({ example: 'Sparkle Cleaners Ltd' })
  @Column({ name: 'account_name', type: 'varchar', length: 255 })
  accountName: string;

  @ApiProperty({ enum: PayoutStatus })
  @Column({
    type: 'varchar',
    length: 20,
    default: PayoutStatus.PENDING,
  })
  status: PayoutStatus;

  @ApiProperty({ nullable: true, description: 'Paystack transfer reference' })
  @Column({ name: 'paystack_reference', type: 'varchar', length: 255, nullable: true })
  paystackReference: string | null;

  @ApiProperty({ nullable: true, description: 'Paystack transfer code' })
  @Column({ name: 'paystack_transfer_code', type: 'varchar', length: 255, nullable: true })
  paystackTransferCode: string | null;

  @ApiProperty({ nullable: true })
  @Column({ name: 'processed_at', type: 'timestamp with time zone', nullable: true })
  processedAt: Date | null;

  @ApiProperty({ nullable: true })
  @Column({ name: 'completed_at', type: 'timestamp with time zone', nullable: true })
  completedAt: Date | null;

  @ApiProperty({ nullable: true })
  @Column({ name: 'failure_reason', type: 'varchar', length: 1000, nullable: true })
  failureReason: string | null;

  @ApiProperty({ nullable: true, description: 'Admin who approved this payout' })
  @Column({ name: 'approved_by', type: 'uuid', nullable: true })
  approvedBy: string | null;

  @ApiProperty({ nullable: true })
  @Column({ name: 'approved_at', type: 'timestamp with time zone', nullable: true })
  approvedAt: Date | null;

  @ApiProperty({ nullable: true, description: 'Weekly payout batch run ID if processed in bulk' })
  @Column({ name: 'batch_id', type: 'uuid', nullable: true })
  batchId: string | null;

  // ─── Withholding / investigation (WS4 1.10) ────────────────────────────────────
  @ApiProperty({ nullable: true, description: 'Reason this payout is withheld for investigation' })
  @Column({ name: 'held_reason', type: 'varchar', length: 1000, nullable: true })
  heldReason: string | null;

  @ApiProperty({ nullable: true })
  @Column({ name: 'held_at', type: 'timestamp with time zone', nullable: true })
  heldAt: Date | null;

  @ApiProperty({ nullable: true, description: 'Admin who placed the hold' })
  @Column({ name: 'held_by', type: 'uuid', nullable: true })
  heldBy: string | null;

  @ApiProperty({ nullable: true, description: 'When an unsubstantiated hold auto-releases to PENDING' })
  @Column({ name: 'auto_release_at', type: 'timestamp with time zone', nullable: true })
  autoReleaseAt: Date | null;

  // ─── Relations ───────────────────────────────────────────────────────────────
  @ManyToOne(() => Vendor, { eager: false })
  @JoinColumn({ name: 'vendor_id' })
  vendor: Vendor | null;

  @ManyToOne(() => Rep, { eager: false })
  @JoinColumn({ name: 'rep_id' })
  rep: Rep | null;
}
