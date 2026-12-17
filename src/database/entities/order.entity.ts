import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { ApiProperty } from '@nestjs/swagger';
import { BaseEntity } from './base.entity';
import { User } from './user.entity';
import { Rep } from './rep.entity';
import { Vendor } from './vendor.entity';
import { Area } from './area.entity';
import { OrderStatus } from '../../common/enums/order-status.enum';
import {
  BigIntTransformer,
  DecimalTransformer,
} from '../../common/transformers/column.transformers';

/** Bag size options */
export type BagSize = 'small' | 'medium' | 'large' | 'xl';

/** Service type options */
export type ServiceType = 'wash_fold' | 'wash_iron';

/** Order flow (catalogue pricing model + rep-only logistics legs) */
export type OrderFlow =
  | 'wash_fold'
  | 'wash_iron'
  | 'bundle'
  // Logistics (mobility) legs — no washing; rep moves clothes A→B.
  | 'logistics_delivery' // origin = vendor shop, destination = recipient/customer
  | 'logistics_collect'; // origin = recipient, destination = vendor shop

/** Who initiated an order. Washing orders are always 'customer'. */
export type OrderRequesterType = 'customer' | 'vendor' | 'guest';

/**
 * When a logistics leg is paid. `on_creation` (default) = paid up front before a
 * rep is dispatched (the normal pay-to-dispatch flow). `on_arrival` = a rep may be
 * dispatched while the leg is still unpaid; the requester pays (self only) when the
 * rep arrives, which funds escrow and advances the leg to SCHEDULED. Non-logistics
 * orders leave this null (treated as on_creation).
 */
export type OrderPaymentTiming = 'on_creation' | 'on_arrival';

/** The non-app counterparty on a logistics leg (a vendor's own customer). */
export interface LogisticsRecipient {
  name: string;
  phone: string;
  address: string;
  latitude: number;
  longitude: number;
}

/**
 * The shop on a logistics leg that has no platform Vendor record. Two cases use it:
 * an off-platform vendor a customer is collecting from or sending to (customer-initiated),
 * and a guest/account-less operator's own shop (guest-initiated) — captured from the
 * guest's verified name and phone. The rep and ops console use these details to reach
 * the shop instead of a nameless pin.
 */
export interface LogisticsCounterparty {
  name: string;
  phone: string;
  address: string;
  latitude: number;
  longitude: number;
}

/** True for the rep-only logistics flows. */
export const LOGISTICS_FLOWS: OrderFlow[] = [
  'logistics_delivery',
  'logistics_collect',
];
export const isLogisticsFlow = (f: OrderFlow | null | undefined): boolean =>
  f === 'logistics_delivery' || f === 'logistics_collect';

/** A selected catalogue item + quantity (wash_iron flow) */
export interface OrderItemSelection {
  itemId: string;
  qty: number;
  /** Customer asked for this item to be dry-cleaned */
  dryClean?: boolean;
  /** Customer flagged this item for stain removal */
  stainRemoval?: boolean;
  /** Free-text handling note for this specific item */
  instructions?: string;
}

/** A single special item in the order */
export interface SpecialItem {
  type: string; // e.g. 'suit', 'agbada', 'duvet'
  qty: number;
}

/** A single line item from the PricingEngine output */
export interface PricingLineItem {
  label: string;
  category: 'bag' | 'special_item' | 'ironing' | 'service_charge' | 'transport';
  unitPriceWP: number | null;
  qty: number | null;
  subtotalWP: number;
}

/** Full PricingEngine output snapshot — stored on the order at placement */
export interface PricingSnapshot {
  lineItems: PricingLineItem[];
  subtotalWP: number;
  serviceChargeWP: number;
  transportWP: number;
  totalWP: number;
  nairaEquivalent: number;
  conversionRateId: string;
  conversionRateSnapshot: number;
  calculatedAt: string;
}

/** One logged garment line (item-based logging). */
export interface GarmentLogLine {
  /** Canonical catalogue item id (null only for legacy free-text logs). */
  itemId: string | null;
  /** Item name snapshotted at log time — safe against later catalogue renames. */
  name: string;
  count: number;
  /** ₦ per unit used for the vendor's earning on this line. */
  unitPriceNaira: number;
  /** true = the vendor's own approved price; false = system median (P50) fallback. */
  pricedByVendor: boolean;
}

/** Structured garment log (item-based) — what new orders store. */
export interface StructuredGarmentLog {
  lines: GarmentLogLine[];
}

/** Legacy free-text garment map, e.g. { shirt: 15, trouser: 8 }. */
export type LegacyGarmentMap = Record<string, number>;

/**
 * Garment count logged by the rep at pickup. New orders store a
 * {@link StructuredGarmentLog} (`{ lines: [...] }`); orders logged before the
 * catalogue migration may hold the legacy `{ garmentType: count }` map.
 */
export type GarmentLog = StructuredGarmentLog | LegacyGarmentMap;

/** Narrow a stored garment log to the structured item-based shape. */
export function isStructuredGarmentLog(
  log: GarmentLog | null | undefined,
): log is StructuredGarmentLog {
  return (
    !!log &&
    typeof log === 'object' &&
    Array.isArray((log as StructuredGarmentLog).lines)
  );
}

/**
 * Core order record.
 *
 * The order is the financial heartbeat of Phase 6:
 *  - All WP values are locked at placement (pricingSnapshot).
 *  - vendorShareWP is calculated + locked at pickup (when rep logs garment count).
 *  - Escrow is released on completion.
 */
@Entity('orders')
export class Order extends BaseEntity {
  @ApiProperty({ example: 'WM-ORD-20260501-000001' })
  @Column({ name: 'reference', type: 'varchar', length: 50, unique: true })
  reference: string;

  @ApiProperty()
  @Column({ name: 'customer_id', type: 'uuid' })
  customerId: string;

  @ApiProperty({
    nullable: true,
    description: 'Set when WP comes from a company benefit',
  })
  @Column({ name: 'company_id', type: 'uuid', nullable: true })
  companyId: string | null;

  @ApiProperty({ nullable: true })
  @Column({ name: 'rep_id', type: 'uuid', nullable: true })
  repId: string | null;

  @ApiProperty({ nullable: true })
  @Column({ name: 'vendor_id', type: 'uuid', nullable: true })
  vendorId: string | null;

  @ApiProperty({
    enum: ['automatic', 'choose'],
    default: 'automatic',
    description:
      "How the vendor is chosen: 'automatic' — platform allocates via broadcast at our prices; " +
      "'choose' — customer picked a specific vendor (chosenVendorId) and paid that vendor's prices.",
  })
  @Column({
    name: 'allocation_mode',
    type: 'varchar',
    length: 12,
    default: 'automatic',
  })
  allocationMode: 'automatic' | 'choose';

  @ApiProperty({
    nullable: true,
    description:
      'The vendor the customer chose (choose mode). Pinned at VENDOR_ASSIGNED into vendorId.',
  })
  @Column({ name: 'chosen_vendor_id', type: 'uuid', nullable: true })
  chosenVendorId: string | null;

  @ApiProperty()
  @Column({ name: 'area_id', type: 'uuid' })
  areaId: string;

  @ApiProperty({
    nullable: true,
    description:
      'Resolved town/location geofence the pickup point fell in (null = legacy or fallback-assigned)',
  })
  @Column({ name: 'area_location_id', type: 'uuid', nullable: true })
  areaLocationId: string | null;

  @ApiProperty({
    default: true,
    description:
      'False when the pickup point was outside all geofences and the order was routed to the nearest covered area',
  })
  @Column({ name: 'coverage_matched', type: 'boolean', default: true })
  coverageMatched: boolean;

  // ─── Service details ─────────────────────────────────────────────────────────

  @ApiProperty({
    enum: ['wash_fold', 'wash_iron', 'bundle'],
    description: 'Order flow (catalogue model)',
  })
  @Column({ name: 'flow', type: 'varchar', length: 20, nullable: true })
  flow: OrderFlow | null;

  @ApiProperty({ nullable: true, description: 'Bag bought (wash_fold flow)' })
  @Column({ name: 'bag_id', type: 'uuid', nullable: true })
  bagId: string | null;

  @ApiProperty({
    nullable: true,
    type: 'array',
    description: 'Selected catalogue items + qty (wash_iron flow)',
  })
  @Column({ name: 'item_selections', type: 'jsonb', nullable: true })
  itemSelections: OrderItemSelection[] | null;

  @ApiProperty({ nullable: true, description: 'Bundle bought (bundle flow)' })
  @Column({ name: 'bundle_id', type: 'uuid', nullable: true })
  bundleId: string | null;

  @ApiProperty({ enum: ['wash_fold', 'wash_iron'] })
  @Column({ name: 'service_type', type: 'varchar', length: 20 })
  serviceType: ServiceType;

  @ApiProperty({
    enum: ['small', 'medium', 'large', 'xl'],
    nullable: true,
    description: 'Legacy bag size (pre-catalogue)',
  })
  @Column({ name: 'bag_size', type: 'varchar', length: 10, nullable: true })
  bagSize: BagSize | null;

  @ApiProperty({
    type: 'array',
    description: 'Special items outside the bag (legacy)',
  })
  @Column({ name: 'special_items', type: 'jsonb', default: '[]' })
  specialItems: SpecialItem[];

  @ApiProperty({ description: 'Number of garments to iron (0 if wash_fold)' })
  @Column({ name: 'ironing_count', type: 'int', default: 0 })
  ironingCount: number;

  // ─── Pickup / schedule ───────────────────────────────────────────────────────

  @ApiProperty()
  @Column({ name: 'pickup_address', type: 'varchar', length: 1000 })
  pickupAddress: string;

  @ApiProperty({ nullable: true })
  @Column({ name: 'pickup_latitude', type: 'float', nullable: true })
  pickupLatitude: number | null;

  @ApiProperty({ nullable: true })
  @Column({ name: 'pickup_longitude', type: 'float', nullable: true })
  pickupLongitude: number | null;

  @ApiProperty()
  @Column({ name: 'scheduled_pickup_at', type: 'timestamp with time zone' })
  scheduledPickupAt: Date;

  @ApiProperty({ nullable: true })
  @Column({
    name: 'special_instructions',
    type: 'varchar',
    length: 1000,
    nullable: true,
  })
  specialInstructions: string | null;

  // ─── Logistics (mobility) legs ───────────────────────────────────────────────
  // Present only for logistics_* flows. A leg moves clothes A→B by rep, no washing.

  @ApiProperty({
    enum: ['customer', 'vendor', 'guest'],
    default: 'customer',
    description: 'Who initiated the order (guest = account-less logistics operator)',
  })
  @Column({
    name: 'requester_type',
    type: 'varchar',
    length: 12,
    default: 'customer',
  })
  requesterType: OrderRequesterType;

  @ApiProperty({
    nullable: true,
    enum: ['on_creation', 'on_arrival'],
    description:
      'Logistics leg: when it is paid — on_creation (pay to dispatch) or on_arrival (dispatch unpaid, pay on arrival)',
  })
  @Column({
    name: 'payment_timing',
    type: 'varchar',
    length: 12,
    nullable: true,
  })
  paymentTiming: OrderPaymentTiming | null;

  @ApiProperty({
    nullable: true,
    description: 'Destination (B) latitude for a logistics leg',
  })
  @Column({ name: 'dropoff_latitude', type: 'float', nullable: true })
  dropoffLatitude: number | null;

  @ApiProperty({
    nullable: true,
    description: 'Destination (B) longitude for a logistics leg',
  })
  @Column({ name: 'dropoff_longitude', type: 'float', nullable: true })
  dropoffLongitude: number | null;

  @ApiProperty({
    nullable: true,
    description: 'Ad-hoc counterparty (vendor-initiated logistics)',
  })
  @Column({ name: 'recipient', type: 'jsonb', nullable: true })
  recipient: LogisticsRecipient | null;

  @ApiProperty({
    nullable: true,
    description:
      'Off-platform vendor shop on a customer-initiated logistics leg (the vendor is not on Washermann)',
  })
  @Column({ name: 'logistics_counterparty', type: 'jsonb', nullable: true })
  logisticsCounterparty: LogisticsCounterparty | null;

  @ApiProperty({
    nullable: true,
    description: 'Platform mobility fee (WP) on a logistics leg',
  })
  @Column({
    name: 'mobility_fee_wp',
    type: 'bigint',
    nullable: true,
    transformer: BigIntTransformer,
  })
  mobilityFeeWp: number | null;

  @ApiProperty({
    nullable: true,
    description: 'Links the two legs of a combined round-trip (collect leg id)',
  })
  @Column({ name: 'parent_order_id', type: 'uuid', nullable: true })
  parentOrderId: string | null;

  @ApiProperty({
    nullable: true,
    description:
      'Combined round-trip: set when the vendor taps “ready to deliver”',
  })
  @Column({
    name: 'ready_to_deliver_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  readyToDeliverAt: Date | null;

  @ApiProperty({
    nullable: true,
    description: 'Public token for the recipient tracking link',
  })
  @Index()
  @Column({
    name: 'tracking_token',
    type: 'varchar',
    length: 64,
    nullable: true,
  })
  trackingToken: string | null;

  // ─── Pricing (locked at placement) ───────────────────────────────────────────

  @ApiProperty({
    description: 'Full PricingEngine output, frozen at order placement',
  })
  @Column({ name: 'pricing_snapshot', type: 'jsonb' })
  pricingSnapshot: PricingSnapshot;

  @ApiProperty({ description: 'Total WashPoints the customer paid' })
  @Column({
    name: 'total_wp',
    type: 'bigint',
    transformer: BigIntTransformer,
  })
  totalWP: number;

  @ApiProperty({ description: 'Naira equivalent snapshotted at placement' })
  @Column({
    name: 'naira_equivalent_snapshot',
    type: 'decimal',
    precision: 15,
    scale: 2,
    transformer: DecimalTransformer,
  })
  nairaEquivalentSnapshot: number;

  @ApiProperty({
    description: 'Conversion rate (WP/₦) snapshotted at placement',
  })
  @Column({
    name: 'conversion_rate_snapshot',
    type: 'decimal',
    precision: 10,
    scale: 4,
    transformer: DecimalTransformer,
  })
  conversionRateSnapshot: number;

  @ApiProperty({ nullable: true })
  @Column({ name: 'conversion_rate_id', type: 'uuid', nullable: true })
  conversionRateId: string | null;

  // ─── Earnings split (locked at picked_up status) ─────────────────────────────

  @ApiProperty({
    nullable: true,
    description: 'Vendor share (WP) — locked when rep logs garment count',
  })
  @Column({
    name: 'vendor_share_wp',
    type: 'bigint',
    nullable: true,
    transformer: BigIntTransformer,
  })
  vendorShareWP: number | null;

  @ApiProperty({ nullable: true })
  @Column({
    name: 'vendor_share_naira_snapshot',
    type: 'decimal',
    precision: 15,
    scale: 2,
    nullable: true,
    transformer: DecimalTransformer,
  })
  vendorShareNairaSnapshot: number | null;

  @ApiProperty({ nullable: true, description: 'Rep share (WP)' })
  @Column({
    name: 'rep_share_wp',
    type: 'bigint',
    nullable: true,
    transformer: BigIntTransformer,
  })
  repShareWP: number | null;

  @ApiProperty({ nullable: true, description: 'Platform revenue (WP)' })
  @Column({
    name: 'platform_share_wp',
    type: 'bigint',
    nullable: true,
    transformer: BigIntTransformer,
  })
  platformShareWP: number | null;

  // ─── Transport (distance-based) ────────────────────────────────────────────────
  @ApiProperty({
    nullable: true,
    description:
      'Transport charged to the customer (estimate over area vendors), in WP',
  })
  @Column({
    name: 'transport_estimate_wp',
    type: 'bigint',
    nullable: true,
    transformer: BigIntTransformer,
  })
  transportEstimateWp: number | null;

  @ApiProperty({
    nullable: true,
    description:
      'Actual transport for the assigned vendor (customer↔vendor round trip), in WP',
  })
  @Column({
    name: 'actual_transport_wp',
    type: 'bigint',
    nullable: true,
    transformer: BigIntTransformer,
  })
  actualTransportWp: number | null;

  @ApiProperty({
    nullable: true,
    description: 'Transport credited to the rep = min(actual, estimate), in WP',
  })
  @Column({
    name: 'rep_transport_wp',
    type: 'bigint',
    nullable: true,
    transformer: BigIntTransformer,
  })
  repTransportWp: number | null;

  @ApiProperty({
    nullable: true,
    description: 'Garment count logged by rep at pickup',
  })
  @Column({ name: 'garment_log', type: 'jsonb', nullable: true })
  garmentLog: GarmentLog | null;

  @ApiProperty({
    nullable: true,
    description:
      'SLA: deliver by this time (pickup + turnaround hours). Feeds rep on-time scoring.',
  })
  @Column({
    name: 'delivery_deadline',
    type: 'timestamp with time zone',
    nullable: true,
  })
  deliveryDeadline: Date | null;

  @ApiProperty({
    nullable: true,
    description:
      'Logged garment types the assigned vendor had NOT priced — their share used the cross-vendor average; vendor sees "no price set for this item" on the order.',
  })
  @Column({ name: 'unpriced_garment_types', type: 'jsonb', nullable: true })
  unpricedGarmentTypes: string[] | null;

  // ─── Status ──────────────────────────────────────────────────────────────────

  @ApiProperty({ enum: OrderStatus })
  @Column({
    type: 'varchar',
    length: 40,
    default: OrderStatus.PENDING_PAYMENT,
  })
  status: OrderStatus;

  @ApiProperty({ nullable: true })
  @Column({
    name: 'cancelled_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  cancelledAt: Date | null;

  @ApiProperty({ nullable: true })
  @Column({
    name: 'cancellation_reason',
    type: 'varchar',
    length: 1000,
    nullable: true,
  })
  cancellationReason: string | null;

  @ApiProperty({ nullable: true })
  @Column({
    name: 'completed_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  completedAt: Date | null;

  @ApiProperty({
    nullable: true,
    description: 'Timestamp after which auto-complete fires',
  })
  @Column({
    name: 'auto_complete_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  autoCompleteAt: Date | null;

  // ─── Exchange verification codes (4 physical handoffs) ────────────────────────
  // Each code is HELD/READ by one party and TYPED by the other to advance status.
  //   1. firstLegCode  (pickup)     — held by REP,      typed by CUSTOMER → PICKED_UP
  //   2. dropoffCode   (drop-off)   — held by VENDOR,   typed by REP      → WITH_VENDOR
  //   3. collectionCode(collection) — held by REP,      typed by VENDOR   → REP_COLLECTED
  //   4. secondLegCode (delivery)   — held by CUSTOMER, typed by REP      → DELIVERED
  @ApiProperty({
    nullable: true,
    description: 'Pickup code — held by the rep, typed by the customer to confirm pickup (→ picked_up)',
  })
  @Column({
    name: 'first_leg_code',
    type: 'varchar',
    length: 4,
    nullable: true,
  })
  firstLegCode: string | null;

  @ApiProperty({
    nullable: true,
    description: 'Drop-off code — held by the vendor, typed by the rep at the facility (→ with_vendor)',
  })
  @Column({
    name: 'dropoff_code',
    type: 'varchar',
    length: 4,
    nullable: true,
  })
  dropoffCode: string | null;

  @ApiProperty({
    nullable: true,
    description: 'Collection code — held by the rep, typed by the vendor when the rep collects (→ rep_collected)',
  })
  @Column({
    name: 'collection_code',
    type: 'varchar',
    length: 4,
    nullable: true,
  })
  collectionCode: string | null;

  @ApiProperty({
    nullable: true,
    description: 'Delivery code — held by the customer, typed by the rep to confirm delivery (→ delivered)',
  })
  @Column({
    name: 'second_leg_code',
    type: 'varchar',
    length: 4,
    nullable: true,
  })
  secondLegCode: string | null;

  // ─── Uncollected / abandonment (WS4 1.6) ───────────────────────────────────────
  @ApiProperty({ description: 'Number of failed delivery attempts' })
  @Column({ name: 'delivery_attempts', type: 'int', default: 0 })
  deliveryAttempts: number;

  @ApiProperty({ description: 'How many uncollected notices have been sent' })
  @Column({ name: 'uncollected_notice_count', type: 'int', default: 0 })
  uncollectedNoticeCount: number;

  @ApiProperty({ nullable: true })
  @Column({
    name: 'first_uncollected_notice_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  firstUncollectedNoticeAt: Date | null;

  @ApiProperty({ nullable: true })
  @Column({
    name: 'last_uncollected_notice_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  lastUncollectedNoticeAt: Date | null;

  @ApiProperty({ nullable: true })
  @Column({
    name: 'abandoned_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  abandonedAt: Date | null;

  @ApiProperty({
    nullable: true,
    description:
      'Disposal outcome for abandoned garments (store_at_cost | donated | sold | disposed)',
  })
  @Column({
    name: 'disposal_method',
    type: 'varchar',
    length: 20,
    nullable: true,
  })
  disposalMethod: string | null;

  @ApiProperty({
    nullable: true,
    description: 'Disposal notes incl. proceeds handling',
  })
  @Column({
    name: 'disposal_note',
    type: 'varchar',
    length: 1000,
    nullable: true,
  })
  disposalNote: string | null;

  @ApiProperty({
    nullable: true,
    description: 'Whether customer has submitted a rating',
  })
  @Column({
    name: 'rated_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  ratedAt: Date | null;

  // ─── Relations ───────────────────────────────────────────────────────────────
  @ManyToOne(() => User, { eager: false })
  @JoinColumn({ name: 'customer_id' })
  customer: User;

  @ManyToOne(() => Rep, { eager: false, nullable: true })
  @JoinColumn({ name: 'rep_id' })
  rep: Rep | null;

  @ManyToOne(() => Vendor, { eager: false, nullable: true })
  @JoinColumn({ name: 'vendor_id' })
  vendor: Vendor | null;

  @ManyToOne(() => Area, { eager: false })
  @JoinColumn({ name: 'area_id' })
  area: Area;
}
