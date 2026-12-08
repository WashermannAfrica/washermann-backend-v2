import {
  Column,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
  CreateDateColumn,
} from 'typeorm';
import { ApiProperty } from '@nestjs/swagger';
import { DecimalTransformer } from '../../common/transformers/column.transformers';

/**
 * A single charge in the stackable charge stack applied on top of an item's
 * P70 base to form its platform price. Reserved keys carry escrow meaning:
 *  - 'wash_rep_commission' funds the rep's escrow share
 *  - 'vat' is a pass-through remittance
 *  - 'platform_margin' / 'service_charge' are platform margin
 */
export interface ChargeStackItem {
  key: string;
  label: string;
  kind: 'percent' | 'fixed';
  value: number;
}

/**
 * Assignment scoring config: composite = wPerf·P + wLoyalty·L + wFair·F + wProx·D (weights sum 1).
 * All sub-signals normalize to [0,1]. Constants tune the normalizers:
 *  - satOrders: tenure log-saturation point
 *  - recencyCapH: hours idle at which the fairness recency boost maxes out
 *  - loadCap: open orders at/above which a candidate is EXCLUDED
 *  - newbieN: below this many completed jobs the newcomer boost applies
 *  - fairnessSlot: reserve 1 of the N broadcast slots for the highest-F candidate
 *  - wProx: weight of the proximity term D (rep only). D = 1 - distanceKm/proxCapKm,
 *    measured from the rep's saved operating location to the order's pickup point.
 *    The area filter still GATES eligibility; proximity only ORDERS the eligible
 *    reps (the "hybrid" model). A rep with no saved location, or an order with no
 *    pickup coordinates, scores a neutral D = 0.5 so the optional feature never
 *    starves a candidate. Vendors do not use proximity: their composite is
 *    renormalized over (wPerf + wLoyalty + wFair), so vendor ranking is unaffected
 *    by wProx.
 *  - proxCapKm: distance (km) at which the proximity term reaches 0.
 */
export interface AssignmentScoringConfig {
  wPerf: number;
  wLoyalty: number;
  wFair: number;
  wProx: number;
  satOrders: number;
  recencyCapH: number;
  loadCap: number;
  newbieN: number;
  fairnessSlot: boolean;
  proxCapKm: number;
}

// Weights sum to 1. The non-proximity split (0.4 : 0.16 : 0.24) keeps the exact
// 0.5 : 0.2 : 0.3 P:L:F ratio vendors have always used once renormalized over
// (1 - wProx), so introducing proximity does not change vendor behaviour.
export const DEFAULT_ASSIGNMENT_SCORING: AssignmentScoringConfig = {
  wPerf: 0.4,
  wLoyalty: 0.16,
  wFair: 0.24,
  wProx: 0.2,
  satOrders: 200,
  recencyCapH: 48,
  loadCap: 5,
  newbieN: 10,
  fairnessSlot: true,
  proxCapKm: 15,
};

/**
 * Single-row table (key/value store) for platform-wide configuration.
 *
 * All values here can be updated live by admin with immediate effect.
 * Existing orders are NEVER retroactively affected — snapshots are taken at
 * order creation time.
 *
 * We store as one typed row rather than an EAV pattern to get type safety
 * and migrations on schema changes.
 */
@Entity('platform_config')
export class PlatformConfig {
  @ApiProperty()
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ApiProperty({
    description:
      'Platform price offset percentage applied on top of vendor weighted average',
    example: 25,
  })
  @Column({
    name: 'platform_price_offset_percent',
    type: 'decimal',
    precision: 5,
    scale: 2,
    default: 25,
    transformer: DecimalTransformer,
  })
  platformPriceOffsetPercent: number;

  @ApiProperty({
    description: 'Rep share of order total as a percentage',
    example: 15,
  })
  @Column({
    name: 'rep_share_percent',
    type: 'decimal',
    precision: 5,
    scale: 2,
    default: 15,
    transformer: DecimalTransformer,
  })
  repSharePercent: number;

  @ApiProperty({
    description: 'Service charge applied to order subtotal as a percentage',
    example: 5,
  })
  @Column({
    name: 'service_charge_percent',
    type: 'decimal',
    precision: 5,
    scale: 2,
    default: 5,
    transformer: DecimalTransformer,
  })
  serviceChargePercent: number;

  @ApiProperty({
    description:
      'Payout rate: how many Naira per WashPoint (vendor/rep payout direction)',
    example: 9,
  })
  @Column({
    name: 'payout_rate_naira_per_wp',
    type: 'decimal',
    precision: 10,
    scale: 4,
    // Launch anchor V=₦6.86/WP (locked). This is the cold-start default for a
    // fresh deployment's singleton config; the rate engine governs it thereafter.
    default: 6.86,
    transformer: DecimalTransformer,
  })
  payoutRateNairaPerWP: number;

  @ApiProperty({
    description:
      'Rating threshold below which a rep is flagged for admin review',
    example: 3.5,
  })
  @Column({
    name: 'low_rating_threshold',
    type: 'decimal',
    precision: 3,
    scale: 2,
    default: 3.5,
    transformer: DecimalTransformer,
  })
  lowRatingThreshold: number;

  @ApiProperty({
    description: 'Default bonus cycle period',
    enum: ['weekly', 'monthly', 'quarterly'],
    example: 'monthly',
  })
  @Column({
    name: 'bonus_cycle_period',
    type: 'varchar',
    length: 20,
    default: 'monthly',
  })
  bonusCyclePeriod: 'weekly' | 'monthly' | 'quarterly';

  @ApiProperty({
    description:
      'Hours before a delivered order is auto-completed if customer does not confirm',
    example: 24,
  })
  @Column({
    name: 'order_auto_complete_hours',
    type: 'int',
    default: 24,
  })
  orderAutoCompleteHours: number;

  @ApiProperty({
    description:
      'Hours from scheduled pickup to the delivery deadline (order SLA — feeds rep on-time scoring)',
    example: 48,
  })
  @Column({
    name: 'order_turnaround_hours',
    type: 'int',
    default: 48,
  })
  orderTurnaroundHours: number;

  @ApiProperty({
    description:
      'Hours an unpaid draft order (PENDING_PAYMENT) is kept before it is auto-cancelled',
    example: 24,
  })
  @Column({
    name: 'draft_order_expiry_hours',
    type: 'int',
    default: 24,
  })
  draftOrderExpiryHours: number;

  // ─── Compliance / due-process windows (WS4) ────────────────────────────────────

  @ApiProperty({
    description:
      'Business days a vendor/rep payout may be withheld for investigation before auto-release',
    example: 10,
  })
  @Column({ name: 'payout_withholding_days', type: 'int', default: 10 })
  payoutWithholdingDays: number;

  @ApiProperty({
    description:
      'Business days a vendor has to respond before a substantiated claim is deducted from earnings',
    example: 5,
  })
  @Column({ name: 'deduction_response_days', type: 'int', default: 5 })
  deductionResponseDays: number;

  @ApiProperty({
    description:
      'Days within which a referral reward may be corrected/clawed back pre-payout',
    example: 60,
  })
  @Column({ name: 'reward_clawback_days', type: 'int', default: 60 })
  rewardClawbackDays: number;

  @ApiProperty({
    description:
      'Days after the first uncollected-garment notice before an order may be treated as abandoned',
    example: 30,
  })
  @Column({ name: 'abandonment_days', type: 'int', default: 30 })
  abandonmentDays: number;

  @ApiProperty({
    description:
      'Business days a vendor/rep has to respond/remedy after a suspension notice before it is enforced; also the internal-review window',
    example: 7,
  })
  @Column({ name: 'suspension_notice_days', type: 'int', default: 7 })
  suspensionNoticeDays: number;

  // ─── Distance-based transport pricing ──────────────────────────────────────────
  // Authored in Naira (₦) — the platform's real economic unit. The engine computes
  // the fare in ₦ from these knobs, then converts to WashPoints at the live rate for
  // the WP-denominated ledger. See TransportService.
  @ApiProperty({
    description:
      'Fixed transport base fare in Naira (added to the per-km amount)',
    example: 350,
  })
  @Column({
    name: 'transport_base_fare_ngn',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
    transformer: DecimalTransformer,
  })
  transportBaseFareNgn: number;

  @ApiProperty({
    description:
      'Transport cost per km in Naira (applied to the round-trip distance)',
    example: 150,
  })
  @Column({
    name: 'transport_per_km_ngn',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
    transformer: DecimalTransformer,
  })
  transportPerKmNgn: number;

  @ApiProperty({ description: 'Minimum transport fee in Naira', example: 0 })
  @Column({
    name: 'transport_min_ngn',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
    transformer: DecimalTransformer,
  })
  transportMinNgn: number;

  @ApiProperty({
    description: 'Maximum transport fee in Naira (0 = no cap)',
    example: 0,
  })
  @Column({
    name: 'transport_max_ngn',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
    transformer: DecimalTransformer,
  })
  transportMaxNgn: number;

  @ApiProperty({
    description:
      'Which statistic to use for the checkout estimate over area vendors',
    enum: ['average', 'p75'],
    example: 'average',
  })
  @Column({
    name: 'transport_estimate_basis',
    type: 'varchar',
    length: 12,
    default: 'average',
  })
  transportEstimateBasis: 'average' | 'p75';

  @ApiProperty({
    description: 'Distance provider',
    enum: ['haversine', 'google'],
    example: 'haversine',
  })
  @Column({
    name: 'transport_distance_provider',
    type: 'varchar',
    length: 12,
    default: 'haversine',
  })
  transportDistanceProvider: 'haversine' | 'google';

  // ─── Logistics / mobility (rep-only jobs) ──────────────────────────────────────
  @ApiProperty({
    description:
      'Flat platform mobility fee in Naira charged per logistics leg on top of transport',
    example: 0,
  })
  @Column({
    name: 'logistics_mobility_fee_ngn',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
    transformer: DecimalTransformer,
  })
  logisticsMobilityFeeNgn: number;

  @ApiProperty({
    description:
      'Platform mobility fee as a % of the leg transport (added to the flat fee)',
    example: 0,
  })
  @Column({
    name: 'logistics_mobility_fee_percent',
    type: 'decimal',
    precision: 6,
    scale: 2,
    default: 0,
    transformer: DecimalTransformer,
  })
  logisticsMobilityFeePercent: number;

  // ─── Logistics leg transport pricing (vendor pickup/delivery) ──────────────────
  // A logistics leg is one-way and priced on its own knobs (separate from wash-order
  // transport): a flat base fare covers the first `includedKm`, then each extra km
  // (rounded up) adds the per-km rate. Authored in Naira; converted to WP at the live
  // rate. See TransportService.legFee.
  @ApiProperty({
    description:
      'Flat logistics leg fare in Naira (covers the first includedKm)',
    example: 1600,
  })
  @Column({
    name: 'logistics_base_fare_ngn',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
    transformer: DecimalTransformer,
  })
  logisticsBaseFareNgn: number;

  @ApiProperty({
    description:
      'Logistics cost per extra km in Naira (beyond includedKm, rounded up)',
    example: 300,
  })
  @Column({
    name: 'logistics_per_km_ngn',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
    transformer: DecimalTransformer,
  })
  logisticsPerKmNgn: number;

  @ApiProperty({
    description:
      'Kilometres covered by the flat logistics base fare before per-km applies',
    example: 3,
  })
  @Column({
    name: 'logistics_included_km',
    type: 'decimal',
    precision: 6,
    scale: 2,
    default: 0,
    transformer: DecimalTransformer,
  })
  logisticsIncludedKm: number;

  @ApiProperty({
    description:
      'Assignment scoring weights & constants (Performance/Loyalty/Fairness composite) — admin-tunable',
  })
  @Column({ name: 'assignment_scoring', type: 'jsonb', nullable: true })
  assignmentScoring: AssignmentScoringConfig | null;

  @ApiProperty({
    description: 'VAT percentage applied on top of subtotal (0 = disabled)',
    example: 7.5,
  })
  @Column({
    name: 'vat_percent',
    type: 'decimal',
    precision: 5,
    scale: 2,
    default: 0,
    transformer: DecimalTransformer,
  })
  vatPercent: number;

  @ApiProperty({
    description:
      'Percentile of vendor prices used when suggesting platform prices (0-100). ' +
      'P70 means the suggestion is above 70% of vendors, protecting margin.',
    example: 70,
  })
  @Column({
    name: 'price_suggestion_percentile',
    type: 'int',
    default: 70,
  })
  priceSuggestionPercentile: number;

  @ApiProperty({
    description:
      'Stackable charges added on top of an item P70 base to form its platform price.',
    type: 'array',
  })
  @Column({ name: 'charge_stack', type: 'jsonb', default: '[]' })
  chargeStack: ChargeStackItem[];

  @ApiProperty({
    description:
      'Ironing surcharge as a percentage of item price — applied only in Wash & Iron.',
    example: 15,
  })
  @Column({
    name: 'ironing_percent',
    type: 'decimal',
    precision: 5,
    scale: 2,
    default: 15,
    transformer: DecimalTransformer,
  })
  ironingPercent: number;

  @ApiProperty({ nullable: true })
  @Column({ name: 'updated_by', type: 'uuid', nullable: true })
  updatedBy: string | null;

  @ApiProperty()
  @CreateDateColumn({ name: 'created_at', type: 'timestamp with time zone' })
  createdAt: Date;

  @ApiProperty()
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp with time zone' })
  updatedAt: Date;
}
