import {
  BadRequestException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, LessThan, Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { isPriceItemLive } from '../../database/entities/vendor-pricing.entity';
import { Order, isLogisticsFlow } from '../../database/entities/order.entity';
import { Company } from '../../database/entities/company.entity';
import { OrderEscrow } from '../../database/entities/order-escrow.entity';
import { OrderFundingLink } from '../../database/entities/order-funding-link.entity';
import { OrderStatusHistory } from '../../database/entities/order-status-history.entity';
import { RatingEvent } from '../../database/entities/rating-event.entity';
import { Rep } from '../../database/entities/rep.entity';
import { Vendor } from '../../database/entities/vendor.entity';
import { VendorVerificationStatus } from '../../common/enums/vendor-verification-status.enum';
import { Wallet } from '../../database/entities/wallet.entity';
import { LedgerEntry } from '../../database/entities/ledger-entry.entity';
import { ConversionRate } from '../../database/entities/conversion-rate.entity';
import { AssignmentBroadcast } from '../../database/entities/assignment-broadcast.entity';
import { PlaceOrderDto } from './dto/place-order.dto';
import { LogGarmentCountDto } from './dto/garment-log.dto';
import { RateOrderDto } from './dto/rate-order.dto';
import { OrderStatus } from '../../common/enums/order-status.enum';
import { LedgerSource } from '../../common/enums/ledger-source.enum';
import { PricingService } from '../pricing/pricing.service';
import { OrderQuoteService, Quote } from '../pricing/order-quote.service';
import { ReferralsService } from '../referrals/referrals.service';
import { VendorsService } from '../vendors/vendors.service';
import { RepsService } from '../reps/reps.service';
import { PlatformConfigService } from '../platform-config/platform-config.service';
import { TransportService } from '../transport/transport.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../users/users.service';
import { AreasService } from '../areas/areas.service';
import { AssignmentService } from '../assignment/assignment.service';
import { CatalogueService } from '../catalogue/catalogue.service';
import { GiftCardsService } from '../gift-cards/gift-cards.service';
import { ReceiptsService } from '../receipts/receipts.service';
import type { GarmentLogLine } from '../../database/entities/order.entity';
import { randomInt } from 'crypto';
import { User } from '@database/entities/user.entity';

/**
 * The order state machine. `transition()` only allows a move that appears here;
 * a same-status re-call is refused with a 400 (not a no-op), so retries/double-taps
 * can't double-apply side effects. REP_ASSIGNED / VENDOR_ASSIGNED / COMPLETED / CANCELLED
 * are set by their own guarded methods (assignment.accept, completeOrder, cancelOrder),
 * not through transition(). REP_EN_ROUTE_PICKUP is optional — a rep may go straight
 * SCHEDULED → PICKED_UP since there's no en-route endpoint yet.
 */
/** Who is looking at an order — determines which exchange codes are exposed. */
type OrderViewer = 'admin' | 'customer' | 'rep' | 'vendor' | 'none';

const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  [OrderStatus.PENDING_PAYMENT]: [OrderStatus.PAID, OrderStatus.CANCELLED],
  [OrderStatus.PAID]: [OrderStatus.BROADCASTING_REP, OrderStatus.CANCELLED],
  [OrderStatus.BROADCASTING_REP]: [
    OrderStatus.REP_ASSIGNED,
    OrderStatus.CANCELLED,
  ],
  [OrderStatus.REP_ASSIGNED]: [
    OrderStatus.BROADCASTING_VENDOR,
    OrderStatus.CANCELLED,
  ],
  [OrderStatus.BROADCASTING_VENDOR]: [
    OrderStatus.VENDOR_ASSIGNED,
    OrderStatus.CANCELLED,
  ],
  [OrderStatus.VENDOR_ASSIGNED]: [OrderStatus.SCHEDULED, OrderStatus.CANCELLED],
  [OrderStatus.SCHEDULED]: [
    OrderStatus.REP_EN_ROUTE_PICKUP,
    OrderStatus.PICKED_UP,
    OrderStatus.CANCELLED,
  ],
  [OrderStatus.REP_EN_ROUTE_PICKUP]: [OrderStatus.PICKED_UP],
  [OrderStatus.PICKED_UP]: [OrderStatus.WITH_VENDOR],
  [OrderStatus.WITH_VENDOR]: [OrderStatus.IN_PROGRESS],
  [OrderStatus.IN_PROGRESS]: [OrderStatus.READY_FOR_DELIVERY],
  [OrderStatus.READY_FOR_DELIVERY]: [OrderStatus.REP_COLLECTED],
  [OrderStatus.REP_COLLECTED]: [OrderStatus.OUT_FOR_DELIVERY],
  [OrderStatus.OUT_FOR_DELIVERY]: [
    OrderStatus.DELIVERED,
    OrderStatus.DELIVERY_FAILED,
  ],
  [OrderStatus.DELIVERY_FAILED]: [
    OrderStatus.OUT_FOR_DELIVERY,
    OrderStatus.DELIVERED,
    OrderStatus.ABANDONED,
  ],
  [OrderStatus.DELIVERED]: [OrderStatus.COMPLETED],
  [OrderStatus.ABANDONED]: [],
  [OrderStatus.COMPLETED]: [],
  [OrderStatus.DISPUTED]: [],
  [OrderStatus.CANCELLED]: [],
};

/** Statuses from which a customer may still cancel (derived from the machine). */
export const CANCELLABLE_STATUSES: OrderStatus[] = (
  Object.keys(ALLOWED_TRANSITIONS) as OrderStatus[]
).filter((s) => ALLOWED_TRANSITIONS[s].includes(OrderStatus.CANCELLED));

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @InjectRepository(Order)
    private orderRepository: Repository<Order>,

    @InjectRepository(OrderEscrow)
    private escrowRepository: Repository<OrderEscrow>,

    @InjectRepository(OrderFundingLink)
    private fundingLinkRepository: Repository<OrderFundingLink>,

    @InjectRepository(OrderStatusHistory)
    private statusHistoryRepository: Repository<OrderStatusHistory>,

    @InjectRepository(RatingEvent)
    private ratingEventRepository: Repository<RatingEvent>,

    @InjectRepository(Rep)
    private repRepository: Repository<Rep>,

    @InjectRepository(User)
    private customerRepository: Repository<User>,

    @InjectRepository(Vendor)
    private vendorRepository: Repository<Vendor>,

    @InjectRepository(Wallet)
    private walletRepository: Repository<Wallet>,

    @InjectRepository(LedgerEntry)
    private ledgerRepository: Repository<LedgerEntry>,

    @InjectRepository(ConversionRate)
    private conversionRateRepository: Repository<ConversionRate>,

    private pricingService: PricingService,
    private orderQuoteService: OrderQuoteService,
    private referralsService: ReferralsService,
    private vendorsService: VendorsService,
    private repsService: RepsService,
    private platformConfigService: PlatformConfigService,
    private transportService: TransportService,
    private notificationsService: NotificationsService,
    private usersService: UsersService,
    private areasService: AreasService,
    // forwardRef: AssignmentModule already depends on OrdersModule (accept flow).
    @Inject(forwardRef(() => AssignmentService))
    private assignmentService: AssignmentService,
    private dataSource: DataSource,
    private configService: ConfigService,
    private catalogueService: CatalogueService,
    private giftCardsService: GiftCardsService,
    private receiptsService: ReceiptsService,
  ) {}

  // ─── Place order ─────────────────────────────────────────────────────────────

  /** Resolve the authoritative quote for the order's flow, validating its required fields. */
  private async quoteForFlow(
    dto: PlaceOrderDto,
    chosenVendorId?: string,
  ): Promise<Quote> {
    if (dto.flow === 'wash_iron') {
      if (!dto.selections?.length) {
        throw new BadRequestException(
          'selections are required for a wash_iron order',
        );
      }
      // Choose-Washerman prices wash_iron items from the chosen vendor's own rates.
      return this.orderQuoteService.quoteWashIron(
        dto.selections,
        chosenVendorId,
      );
    }
    if (dto.flow === 'wash_fold') {
      if (!dto.bagId)
        throw new BadRequestException(
          'bagId is required for a wash_fold order',
        );
      return this.orderQuoteService.quoteBag(dto.bagId);
    }
    if (!dto.bundleId)
      throw new BadRequestException('bundleId is required for a bundle order');
    return this.orderQuoteService.quoteBundle(dto.bundleId);
  }

  /**
   * Decompose an order total into its charge components for escrow reconciliation.
   *
   * Every catalogue item price = base × (1 + Σ charge%), and wash_iron adds a
   * uniform ironing layer on top, so the base and each percentage charge can be
   * recovered by ratio. Fixed (non-percent) charges aren't decomposed here — they
   * fold into the platform remainder. Snapshotted at placement so later config
   * changes never alter a placed order's split.
   */
  private decomposeCharges(
    totalWp: number,
    flow: PlaceOrderDto['flow'],
    config: {
      chargeStack?: { key: string; kind: string; value: number }[];
      ironingPercent?: number;
    },
  ): { baseWP: number; commissionWP: number; vatWP: number } {
    const stack = config.chargeStack ?? [];
    const sumPct = stack
      .filter((c) => c.kind === 'percent')
      .reduce((s, c) => s + Number(c.value), 0);
    const commissionPct = Number(
      stack.find((c) => c.key === 'wash_rep_commission')?.value ?? 0,
    );
    const vatPct = Number(stack.find((c) => c.key === 'vat')?.value ?? 0);
    const I =
      flow === 'wash_iron' ? Number(config.ironingPercent ?? 0) / 100 : 0;
    const S = sumPct / 100;
    const baseWP = Math.round(totalWp / ((1 + S) * (1 + I)));
    return {
      baseWP,
      commissionWP: Math.round(baseWP * (commissionPct / 100)),
      vatWP: Math.round(baseWP * (vatPct / 100)),
    };
  }

  async placeOrder(customerId: string, dto: PlaceOrderDto) {
    // 0. Profile-completion gate — customer must have phone + saved address
    await this.usersService.assertOrderEligibility(customerId);

    // 0. Geofence resolution — the AREA IS DERIVED SERVER-SIDE from the required
    //    pickup coordinates. Inside a coverage circle → that area (covered); outside
    //    all circles → the nearest area (never reject; logged as a coverage gap).
    //    The client areaId is only a fallback for the edge case where no area has
    //    any location circle configured yet.
    let areaId = dto.areaId;
    let areaLocationId: string | null = null;
    let coverageMatched = true;
    const resolution = await this.areasService.resolveAreaForPoint(
      dto.pickupLatitude,
      dto.pickupLongitude,
      {
        userId: customerId,
        addressText: dto.pickupAddress,
        source: 'order_placed',
      },
    );
    if (dto.areaId) {
      // The customer assigned an area to this pickup address (manual override);
      // that choice is authoritative, so trust it over the geofence. Validate it
      // exists (clean 400 instead of a raw FK 500), and mark covered. If the
      // geofence happens to agree, keep its matched location for routing.
      await this.areasService.findOne(dto.areaId);
      areaId = dto.areaId;
      areaLocationId =
        resolution && resolution.covered && resolution.area.id === dto.areaId
          ? resolution.location.id
          : null;
      coverageMatched = true;
    } else if (resolution) {
      areaId = resolution.area.id;
      areaLocationId = resolution.covered ? resolution.location.id : null;
      coverageMatched = resolution.covered;
    }
    if (!areaId) {
      throw new BadRequestException(
        'Could not determine a service area for these coordinates, and no fallback area was provided.',
      );
    }

    // 0b. Choose-Washerman — validate the chosen vendor serves this area and is verified.
    const allocationMode: 'automatic' | 'choose' =
      dto.allocationMode ?? 'automatic';
    let chosenVendor: Vendor | null = null;
    if (allocationMode === 'choose') {
      if (!dto.vendorId)
        throw new BadRequestException(
          'vendorId is required when choosing a washerman',
        );
      chosenVendor = await this.vendorRepository.findOne({
        where: { id: dto.vendorId },
      });
      if (!chosenVendor)
        throw new BadRequestException('Chosen washerman not found');
      if (
        chosenVendor.verificationStatus !== VendorVerificationStatus.VERIFIED
      ) {
        throw new BadRequestException('Chosen washerman is not available');
      }
      if (
        !Array.isArray(chosenVendor.areaIds) ||
        chosenVendor.areaIds.length === 0
      ) {
        throw new BadRequestException(
          'Chosen washerman does not serve this area',
        );
      }
      if (!chosenVendor.areaIds.includes(areaId)) {
        // The resolver picks one area for the pickup, but coverage circles can
        // overlap or sit adjacent, so the resolved area may be a sibling of the
        // one this vendor serves. The customer chose this vendor from the list
        // of vendors serving their pickup, so honor it whenever the vendor
        // actually covers the point via one of their own areas, and bill
        // against that area. Only reject when no area of theirs covers it.
        const covering = await this.areasService.vendorAreaCoveringPoint(
          chosenVendor.areaIds,
          dto.pickupLatitude,
          dto.pickupLongitude,
        );
        if (!covering) {
          throw new BadRequestException(
            'Chosen washerman does not serve this area',
          );
        }
        areaId = covering.areaId;
        areaLocationId = covering.locationId;
        coverageMatched = true;
      }
    }

    // 1. Authoritative quote for the chosen flow (server-side; client prices ignored).
    //    In choose mode, wash_iron items are priced from the chosen vendor's own rates.
    const quote = await this.quoteForFlow(dto, chosenVendor?.id);
    const cfg = await this.platformConfigService.getConfig();

    // Distance-based transport estimate — coordinates are mandatory (no flat fallback).
    if (dto.pickupLatitude == null || dto.pickupLongitude == null) {
      throw new BadRequestException(
        'Pickup coordinates are required to price transport',
      );
    }
    const pickupCoord = { lat: dto.pickupLatitude, lng: dto.pickupLongitude };
    // Choose mode with a located vendor → charge the exact round-trip to that vendor;
    // otherwise estimate across the area's located vendors.
    const transportEst =
      chosenVendor?.latitude != null && chosenVendor?.longitude != null
        ? await this.transportService.actualForVendor(pickupCoord, {
            lat: chosenVendor.latitude,
            lng: chosenVendor.longitude,
          })
        : await this.transportService.estimateForArea(pickupCoord, areaId);
    const transportWp = transportEst.transportWp;
    const transportNgn =
      quote.conversionRateSnapshot > 0
        ? Math.round(transportWp / quote.conversionRateSnapshot)
        : 0;

    // Shape the quote into the pricing snapshot the rest of the method consumes.
    const pricing = {
      lineItems: quote.lines.map((l) => ({
        label: l.name,
        category: (dto.flow === 'wash_fold' ? 'bag' : 'special_item') as
          | 'bag'
          | 'special_item',
        unitPriceWP: Math.round(l.unitNgn * quote.conversionRateSnapshot),
        qty: l.qty,
        subtotalWP: Math.round(l.subtotalNgn * quote.conversionRateSnapshot),
      })),
      subtotalWP: quote.totalWp,
      serviceChargeWP: 0,
      vatWP: 0,
      transportWP: transportWp,
      totalWP: quote.totalWp + transportWp,
      nairaEquivalent: quote.totalNgn + transportNgn,
      conversionRateId: quote.conversionRateId,
      conversionRateSnapshot: quote.conversionRateSnapshot,
      calculatedAt: quote.calculatedAt,
      // Charge decomposition, frozen for escrow reconciliation at completion.
      charges: this.decomposeCharges(quote.totalWp, dto.flow, cfg),
    };

    // 2. Generate order reference
    const ref = await this.generateReference();

    // The order is created as a DRAFT (PENDING_PAYMENT). No wallet debit or escrow
    // happens until the customer confirms payment — see confirmPayment().
    const result = await this.dataSource.transaction(async (manager) => {
      const order = manager.create(Order, {
        reference: ref,
        customerId,
        companyId: dto.companyId ?? null,
        repId: null,
        vendorId: null,
        allocationMode,
        chosenVendorId: chosenVendor?.id ?? null,
        areaId,
        areaLocationId,
        coverageMatched,
        flow: dto.flow,
        bagId: dto.flow === 'wash_fold' ? (dto.bagId ?? null) : null,
        itemSelections:
          dto.flow === 'wash_iron' ? (dto.selections ?? null) : null,
        bundleId: dto.flow === 'bundle' ? (dto.bundleId ?? null) : null,
        serviceType: dto.flow === 'bundle' ? 'wash_fold' : dto.flow,
        bagSize: null,
        specialItems: [],
        ironingCount: 0,
        pickupAddress: dto.pickupAddress,
        pickupLatitude: dto.pickupLatitude ?? null,
        pickupLongitude: dto.pickupLongitude ?? null,
        scheduledPickupAt: new Date(dto.scheduledPickupAt),
        // SLA: deliver within the configured turnaround from the scheduled pickup.
        deliveryDeadline: new Date(
          new Date(dto.scheduledPickupAt).getTime() +
            cfg.orderTurnaroundHours * 3600_000,
        ),
        specialInstructions: dto.specialInstructions ?? null,
        pricingSnapshot: pricing as any,
        totalWP: pricing.totalWP,
        nairaEquivalentSnapshot: pricing.nairaEquivalent,
        conversionRateSnapshot: pricing.conversionRateSnapshot,
        conversionRateId: pricing.conversionRateId,
        vendorShareWP: null,
        vendorShareNairaSnapshot: null,
        repShareWP: null,
        platformShareWP: null,
        transportEstimateWp: transportWp,
        garmentLog: null,
        status: OrderStatus.PENDING_PAYMENT,
        autoCompleteAt: null,
      });
      await manager.save(order);

      // Status history: draft created, awaiting payment.
      await manager.save(
        manager.create(OrderStatusHistory, {
          orderId: order.id,
          fromStatus: null,
          toStatus: OrderStatus.PENDING_PAYMENT,
          triggeredBy: customerId,
          triggeredByRole: 'customer',
          note: 'Order created — awaiting payment',
        }),
      );

      return { order, pricing };
    });

    const WASH_SERVICE_LABEL: Record<string, string> = {
      wash_fold: 'Wash & Fold',
      wash_iron: 'Wash & Iron',
      bundle: 'Bundle',
    };
    void this.notificationsService
      .notifyAdminsNewOrder({
        orderId: result.order.id,
        orderRef: result.order.reference,
        customerId,
        serviceLabel: WASH_SERVICE_LABEL[dto.flow] ?? 'Laundry',
        amountNaira: result.pricing.nairaEquivalent ?? 0,
        pickupAddress: result.order.pickupAddress,
        awaitingPayment: true,
      })
      .catch((e) =>
        this.logger.warn(`Admin new-order notice failed: ${e?.message ?? e}`),
      );

    return result;
  }

  /**
   * Confirm and pay for a draft order (PENDING_PAYMENT). Optionally redeems a gift
   * card to top up the wallet first, then debits the wallet, places escrow, marks the
   * order PAID and starts the rep broadcast. Idempotent: a PAID order returns as-is.
   */
  async confirmPayment(
    orderId: string,
    customerId: string,
    opts: { giftCardCode?: string } = {},
  ) {
    const order = await this.findOne(orderId);
    if (order.customerId !== customerId)
      throw new ForbiddenException('Access denied');
    if (order.status === OrderStatus.PAID) return { order, alreadyPaid: true };
    if (order.status !== OrderStatus.PENDING_PAYMENT) {
      throw new BadRequestException('This order is no longer awaiting payment');
    }

    // Optional gift-card augmentation — credits the wallet before we charge it.
    if (opts.giftCardCode) {
      await this.giftCardsService.redeemGiftCard(
        opts.giftCardCode.trim(),
        customerId,
      );
    }

    const wallet = await this.walletRepository.findOne({
      where: { userId: customerId },
    });
    if (!wallet) throw new NotFoundException('User wallet not found');
    if (wallet.balance < order.totalWP) {
      throw new BadRequestException(
        `Insufficient WashPoints. Required: ${order.totalWP} WP, Available: ${wallet.balance} WP`,
      );
    }

    await this.dataSource.transaction(async (manager) => {
      // Debit wallet — proportionally reduce fiatBalanceKobo (WACB method).
      const balanceBefore = wallet.balance;
      const fiatBefore = wallet.fiatBalanceKobo ?? 0;
      const fiatDeductKobo =
        balanceBefore > 0
          ? Math.round((order.totalWP / balanceBefore) * fiatBefore)
          : 0;
      wallet.balance -= order.totalWP;
      wallet.fiatBalanceKobo = Math.max(0, fiatBefore - fiatDeductKobo);
      await manager.save(wallet);

      await manager.save(
        manager.create(LedgerEntry, {
          walletId: wallet.id,
          userId: customerId,
          type: 'debit',
          amount: order.totalWP,
          balanceBefore,
          balanceAfter: wallet.balance,
          source: LedgerSource.ORDER_DEBIT,
          conversionRateId: order.conversionRateId,
          conversionRateSnapshot: order.conversionRateSnapshot,
          reference: order.reference,
          description: `Order payment: ${order.reference}`,
          metadata: null,
          vaultId: null,
          fiatAmountKobo: null,
          fiatCurrency: null,
        }),
      );

      // Escrow the funds.
      await manager.save(
        manager.create(OrderEscrow, {
          orderId: order.id,
          wpAmount: order.totalWP,
          nairaEquivalent: order.nairaEquivalentSnapshot,
          conversionRateId: order.conversionRateId,
          status: 'held',
        }),
      );

      order.status = OrderStatus.PAID;
      // Generate all four exchange verification codes up front — one per physical
      // handoff. Each is persisted and later exposed only to the party that HOLDS it.
      order.firstLegCode = this.generateVerificationCode();   // pickup:     rep holds, customer types
      order.dropoffCode = this.generateVerificationCode();    // drop-off:   vendor holds, rep types
      order.collectionCode = this.generateVerificationCode(); // collection: rep holds, vendor types
      order.secondLegCode = this.generateVerificationCode();  // delivery:   customer holds, rep types
      await manager.save(order);

      await manager.save(
        manager.create(OrderStatusHistory, {
          orderId: order.id,
          fromStatus: OrderStatus.PENDING_PAYMENT,
          toStatus: OrderStatus.PAID,
          triggeredBy: customerId,
          triggeredByRole: 'customer',
          note: 'Payment confirmed',
        }),
      );
    });

    this.notificationsService.notifyOrderPlaced({
      customerId,
      orderRef: order.reference,
      totalWP: order.totalWP,
      nairaEquivalent: order.nairaEquivalentSnapshot ?? 0,
      pickupAddress: order.pickupAddress,
      scheduledPickupAt: order.scheduledPickupAt
        ? new Date(order.scheduledPickupAt).toLocaleString('en-NG', {
            dateStyle: 'medium',
            timeStyle: 'short',
          })
        : '',
    });

    // Produce the customer's payment receipt the moment payment is confirmed.
    // Fire-and-forget: rendering must never block or fail the payment. The
    // payout receipts (vendor/rep/platform) remain a completion-time concern.
    this.receiptsService.generateForOrderSafe(order.id, ['customer']);

    // A pay-on-arrival logistics leg already has its rep (pre-assigned by admin
    // before payment). Paying now funds escrow, so skip the broadcast and advance
    // it straight to SCHEDULED (the logistics branch of startVendorAssignment).
    // Everything else auto-starts the rep broadcast the moment payment lands.
    // Fire-and-forget: an assignment hiccup must not fail a settled payment.
    if (isLogisticsFlow(order.flow) && order.repId) {
      this.assignmentService
        .startVendorAssignment(order.id)
        .catch((err) =>
          this.logger.warn(
            `Auto-schedule failed for ${order.reference}: ${(err as Error).message}`,
          ),
        );
    } else {
      this.assignmentService
        .startRepAssignment(order.id)
        .catch((err) =>
          this.logger.warn(
            `Auto-start assignment failed for ${order.reference}: ${(err as Error).message}`,
          ),
        );
    }

    return { order, alreadyPaid: false };
  }

  // ─── List orders (admin / customer) ──────────────────────────────────────────

  async findAll(query: {
    page?: number;
    limit?: number;
    customerId?: string;
    repId?: string;
    vendorId?: string;
    status?: OrderStatus;
    areaId?: string;
    serviceType?: string;
    search?: string;
    sortBy?: string;
    sortDir?: 'ASC' | 'DESC';
    flow?: string;
    from?: string;
    to?: string;
    /** Scopes which exchange codes are returned (default 'admin' = all). */
    viewer?: OrderViewer;
  }) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));

    // Whitelist sortable columns — never interpolate a raw sort key into SQL.
    const SORTABLE: Record<string, string> = {
      createdAt: 'o.createdAt',
      date: 'o.createdAt',
      amount: 'o.totalWP',
      status: 'o.status',
      reference: 'o.reference',
    };
    const sortCol = SORTABLE[query.sortBy ?? ''] ?? 'o.createdAt';
    const sortDir = query.sortDir === 'ASC' ? 'ASC' : 'DESC';

    const qb = this.orderRepository
      .createQueryBuilder('o')
      // Enrich rows with the customer/company/area names the admin list shows,
      // instead of leaving the UI with raw UUIDs.
      .leftJoin('o.customer', 'cust')
      .addSelect(['cust.id', 'cust.fullName', 'cust.email'])
      .leftJoin('o.area', 'ar')
      .addSelect(['ar.id', 'ar.name'])
      .leftJoinAndMapOne('o.company', Company, 'co', 'co.id = o.company_id')
      .orderBy(sortCol, sortDir)
      .skip((page - 1) * limit)
      .take(limit);

    if (query.customerId)
      qb.andWhere('o.customerId = :c', { c: query.customerId });
    if (query.repId) qb.andWhere('o.repId = :r', { r: query.repId });
    if (query.vendorId) qb.andWhere('o.vendorId = :v', { v: query.vendorId });
    if (query.status) qb.andWhere('o.status = :s', { s: query.status });
    if (query.areaId) qb.andWhere('o.areaId = :a', { a: query.areaId });
    if (query.serviceType)
      qb.andWhere('o.serviceType = :svc', { svc: query.serviceType });
    if (query.flow) {
      // 'logistics' selects both logistics leg flows; otherwise match the exact flow.
      if (query.flow === 'logistics')
        qb.andWhere("o.flow IN ('logistics_delivery','logistics_collect')");
      else qb.andWhere('o.flow = :flow', { flow: query.flow });
    }
    if (query.search)
      qb.andWhere('o.reference ILIKE :q', { q: `%${query.search}%` });
    // Date-range filter on createdAt (YYYY-MM-DD). `to` is inclusive of the whole day.
    if (query.from) qb.andWhere('o.createdAt >= :from', { from: `${query.from}T00:00:00.000Z` });
    if (query.to) qb.andWhere('o.createdAt <= :to', { to: `${query.to}T23:59:59.999Z` });

    const [rows, total] = await qb.getManyAndCount();
    const data = rows.map((o) => this.decorate(o, query.viewer ?? 'admin'));
    return {
      data,
      meta: { total, page, limit, pages: Math.ceil(total / limit) },
    };
  }

  /**
   * The exchange codes a viewer may see — only the one(s) they physically HOLD
   * and read aloud. Exposed under clear names for the mobile apps. A party never
   * sees a code they are meant to type (that is what prevents faking a handoff).
   */
  private scopedCodes(o: Order, viewer: OrderViewer) {
    switch (viewer) {
      case 'admin':
        return {
          pickupCode: o.firstLegCode,
          dropoffCode: o.dropoffCode,
          collectionCode: o.collectionCode,
          deliveryCode: o.secondLegCode,
        };
      case 'rep':
        return { pickupCode: o.firstLegCode, collectionCode: o.collectionCode };
      case 'vendor':
        return { dropoffCode: o.dropoffCode };
      case 'customer':
        return { deliveryCode: o.secondLegCode };
      default:
        return {};
    }
  }

  /** Decide which codes a caller may see on an order (admin > owner/assignee). */
  private viewerFor(o: Order, caller?: { userId: string; roles?: string[] }): OrderViewer {
    if (!caller) return 'admin';
    const roles = caller.roles ?? [];
    if (roles.includes('admin') || roles.includes('finance') || roles.includes('dispute_resolver')) {
      return 'admin';
    }
    if (o.customerId === caller.userId) return 'customer';
    const anyO = o as Order & {
      rep?: { user?: { id?: string } };
      vendor?: { user?: { id?: string } };
    };
    if (anyO.rep?.user?.id === caller.userId) return 'rep';
    if (anyO.vendor?.user?.id === caller.userId) return 'vendor';
    return 'none';
  }

  /** Flatten the joins onto the order and expose only the viewer's own codes. */
  private decorate(o: Order, viewer: OrderViewer = 'admin') {
    const anyO = o as Order & {
      customer?: { fullName?: string; email?: string };
      company?: { name?: string };
      area?: { name?: string };
      vendor?: {
        businessName?: string | null;
        latitude?: number | null;
        longitude?: number | null;
        user?: { fullName?: string; phone?: string };
      };
      rep?: { user?: { fullName?: string; phone?: string } };
    };
    const base: Record<string, unknown> = {
      ...o,
      customerName: anyO.customer?.fullName ?? null,
      customerEmail: anyO.customer?.email ?? null,
      companyName: anyO.company?.name ?? null,
      areaName: anyO.area?.name ?? null,
      // Off-platform customer bookings have no vendor record; fall back to the
      // typed counterparty so ops/reps can still see and reach the shop.
      vendorName:
        anyO.vendor?.businessName ??
        anyO.vendor?.user?.fullName ??
        o.logisticsCounterparty?.name ??
        null,
      vendorPhone:
        anyO.vendor?.user?.phone ?? o.logisticsCounterparty?.phone ?? null,
      // Where the rep drops the laundry: an on-platform vendor has only a shop
      // pin (no stored street), an off-platform shop carries a typed address too.
      vendorAddress: o.logisticsCounterparty?.address ?? null,
      vendorLatitude:
        anyO.vendor?.latitude ?? o.logisticsCounterparty?.latitude ?? null,
      vendorLongitude:
        anyO.vendor?.longitude ?? o.logisticsCounterparty?.longitude ?? null,
      repName: anyO.rep?.user?.fullName ?? null,
      repPhone: anyO.rep?.user?.phone ?? null,
    };
    // Never leak the raw code columns; expose only the scoped, clearly-named codes.
    delete base.firstLegCode;
    delete base.secondLegCode;
    delete base.dropoffCode;
    delete base.collectionCode;
    Object.assign(base, this.scopedCodes(o, viewer));
    return base;
  }

  // ─── Get one order ────────────────────────────────────────────────────────────

  async findOne(id: string) {
    const order = await this.orderRepository.findOne({ where: { id } });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  /**
   * Order detail — enriched with customer/company/area/vendor/rep names. Codes are
   * scoped to the caller: admin/finance see all; the owner, assigned rep and
   * assigned vendor each see only the code(s) they hold. Omit `caller` for admin.
   */
  async getDetail(id: string, caller?: { userId: string; roles?: string[] }) {
    const order = await this.orderRepository
      .createQueryBuilder('o')
      .leftJoin('o.customer', 'cust')
      .addSelect(['cust.id', 'cust.fullName', 'cust.email', 'cust.phone'])
      .leftJoin('o.area', 'ar')
      .addSelect(['ar.id', 'ar.name'])
      // Assigned vendor + rep (with their user for name/phone) so Finance/admin
      // can see who is attached to the order, not just raw ids.
      .leftJoin('o.vendor', 'vend')
      .addSelect(['vend.id', 'vend.businessName', 'vend.latitude', 'vend.longitude'])
      .leftJoin('vend.user', 'vendUser')
      .addSelect(['vendUser.id', 'vendUser.fullName', 'vendUser.phone'])
      .leftJoin('o.rep', 'rep')
      .addSelect(['rep.id'])
      .leftJoin('rep.user', 'repUser')
      .addSelect(['repUser.id', 'repUser.fullName', 'repUser.phone'])
      .leftJoinAndMapOne('o.company', Company, 'co', 'co.id = o.company_id')
      .where('o.id = :id', { id })
      .getOne();
    if (!order) throw new NotFoundException('Order not found');
    const detail = this.decorate(order, this.viewerFor(order, caller));
    // Surface the order's shareable payment link (if one was ever created) so the
    // admin can show and copy it. The link is a persisted funding link reused while
    // active; this reads the latest one for the order without creating anything.
    return { ...detail, paymentLink: await this.paymentLinkSummary(order) };
  }

  /**
   * The order's shareable payment link as the admin should see it, or null when none
   * was ever created. Reports the effective status (paid once the order leaves
   * PENDING_PAYMENT, expired past its TTL) so stale links read correctly.
   */
  private async paymentLinkSummary(order: Order): Promise<{
    shareUrl: string;
    token: string;
    status: 'active' | 'paid' | 'expired' | 'cancelled';
    purpose: 'self' | 'sponsor';
    amountNaira: number;
    expiresAt: Date;
  } | null> {
    const link = await this.fundingLinkRepository.findOne({
      where: { orderId: order.id },
      order: { createdAt: 'DESC' },
    });
    if (!link) return null;

    let status = link.status;
    if (status === 'active') {
      if (order.status !== OrderStatus.PENDING_PAYMENT || link.paidAt) {
        status = 'paid';
      } else if (link.expiresAt <= new Date()) {
        status = 'expired';
      }
    }

    const base =
      this.configService.get<string>('app.sponsorLinkBase') ||
      `${this.configService.get<string>('app.landingUrl')}/sponsor`;
    return {
      shareUrl: `${base.replace(/\/$/, '')}/${link.token}`,
      token: link.token,
      status,
      purpose: link.purpose,
      amountNaira: link.amountKobo / 100,
      expiresAt: link.expiresAt,
    };
  }

  async findByReference(ref: string) {
    const order = await this.orderRepository.findOne({
      where: { reference: ref },
    });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  // ─── Status transitions (triggered by rep, vendor, customer, system) ─────────

  async transition(
    orderId: string,
    toStatus: OrderStatus,
    triggeredBy: string | null,
    role: 'system' | 'customer' | 'rep' | 'vendor' | 'admin',
    note?: string,
  ) {
    const order = await this.findOne(orderId);

    const prev = order.status;

    // Refuse a redundant same-status re-update outright. transition() re-runs its
    // side effects every call (a duplicate status-history row, re-fired
    // notifications, and for DELIVERED a double-counted rep delivery stat +
    // pushed-forward auto-complete). rep/vendorTransition don't pre-check the
    // prior status, so a mobile double-tap or a network retry would otherwise
    // land here — it must fail cleanly instead of silently double-applying.
    if (prev === toStatus) {
      throw new BadRequestException(
        `Order is already in status "${toStatus}"`,
      );
    }

    // State-machine guard: only legal moves.
    if (!ALLOWED_TRANSITIONS[prev]?.includes(toStatus)) {
      throw new BadRequestException(
        `Illegal order transition: ${prev} → ${toStatus}`,
      );
    }

    order.status = toStatus;

    // Set auto-complete timestamp when delivered
    if (toStatus === OrderStatus.DELIVERED) {
      const config = await this.platformConfigService.getConfig();
      const hoursMs = config.orderAutoCompleteHours * 60 * 60 * 1000;
      order.autoCompleteAt = new Date(Date.now() + hoursMs);

      // Scoring signal: was this delivery on time vs the order SLA?
      if (order.repId) {
        const onTime =
          !order.deliveryDeadline || new Date() <= order.deliveryDeadline;
        await this.repRepository
          .createQueryBuilder()
          .update(Rep)
          .set({
            totalDeliveries: () => '"total_deliveries" + 1',
            ...(onTime
              ? { onTimeDeliveries: () => '"on_time_deliveries" + 1' }
              : {}),
          })
          .where('id = :id', { id: order.repId })
          .execute();
      }
    }

    if (toStatus === OrderStatus.COMPLETED) {
      order.completedAt = new Date();
    }

    if (toStatus === OrderStatus.CANCELLED) {
      order.cancelledAt = new Date();
    }

    if (toStatus === OrderStatus.ABANDONED) {
      order.abandonedAt = new Date();
    }

    await this.orderRepository.save(order);

    await this.statusHistoryRepository.save(
      this.statusHistoryRepository.create({
        orderId,
        fromStatus: prev,
        toStatus,
        triggeredBy,
        triggeredByRole: role,
        note: note ?? null,
      }),
    );

    // Fire transition-based notifications
    if (toStatus === OrderStatus.REP_EN_ROUTE_PICKUP) {
      this.notificationsService.notifyOrderRepEnRoute({
        customerId: order.customerId,
        repId: order.repId!,
        orderRef: order.reference,
      });
    }
    if (toStatus === OrderStatus.PICKED_UP) {
      this.notificationsService.notifyOrderPickedUp({
        customerId: order.customerId,
        vendorId: order.vendorId!,
        repId: order.repId!,
        orderRef: order.reference,
      });
    }
    if (toStatus === OrderStatus.DELIVERED) {
      this.notificationsService.notifyOrderDelivered({
        customerId: order.customerId,
        vendorId: order.vendorId,
        repId: order.repId,
        orderRef: order.reference,
      });
    }

    return order;
  }

  async customerConfirmPickup(
    orderId: string,
    customerUserId: string,
    code: string,
  ) {
    const order = await this.findOne(orderId);

    await this.assertCustomerOwnsOrder(order, customerUserId);

    if (order.status !== OrderStatus.REP_EN_ROUTE_PICKUP) {
      throw new BadRequestException(
        'Order is not currently awaiting pickup confirmation',
      );
    }

    if (order.firstLegCode !== code.toUpperCase()) {
      throw new BadRequestException('Invalid pickup verification code');
    }

    const updated = await this.transition(
      orderId,
      OrderStatus.PICKED_UP,
      customerUserId,
      'customer',
    );
    return this.decorate(updated, 'customer');
  }

  // ─── Rep-driven status transitions (ownership-checked) ───────────────────────

  /** Only the rep assigned to this order may act on it. */
  private async assertRepAssigned(
    order: Order,
    repUserId: string,
  ): Promise<void> {
    if (order.repId) {
      const rep = await this.repRepository.findOne({
        where: { id: order.repId },
      });
      if (!rep || rep.userId !== repUserId) {
        throw new ForbiddenException('You are not assigned to this order');
      }
    }
  }

  private async assertCustomerOwnsOrder(
    order: Order,
    customerUserId: string,
  ): Promise<void> {
    const customer = await this.customerRepository.findOne({
      where: { id: order.customerId },
    });

    if (!customer || customer.id !== customerUserId) {
      throw new ForbiddenException('You do not own this order');
    }
  }

  /**
   * A rep-initiated status change. Verifies the caller is the assigned rep,
   * then defers to the state-machine guard in transition() (which rejects any
   * illegal move with a clean 400).
   */
  async repTransition(
    orderId: string,
    toStatus: OrderStatus,
    repUserId: string,
    code?: string,
  ) {
    const order = await this.findOne(orderId);
    await this.assertRepAssigned(order, repUserId);
    // Verify second-leg code when rep delivers the order to the customer.
    if (toStatus === OrderStatus.DELIVERED) {
      if (!code || order.secondLegCode !== code.toUpperCase()) {
        throw new BadRequestException('Invalid delivery verification code');
      }
    }

    const updatedOrder = await this.transition(orderId, toStatus, repUserId, 'rep');
    // Scope the response to the rep (pickup + collection codes only). The rep's
    // pickup code is now read from the order itself (no special one-off payload).
    return this.decorate(updatedOrder, 'rep');
  }

  /** Only the vendor assigned to this order may act on it. */
  private async assertVendorAssigned(
    order: Order,
    vendorUserId: string,
  ): Promise<void> {
    if (!order.vendorId) {
      throw new ForbiddenException('No vendor is assigned to this order');
    }

    if (order.vendorId) {
      const vendor = await this.vendorRepository.findOne({
        where: { id: order.vendorId },
      });
      if (!vendor || vendor.userId !== vendorUserId) {
        throw new ForbiddenException('You are not assigned to this order');
      }
    }
  }

  /**
   * A vendor-initiated status change. Verifies the caller is the assigned
   * vendor, then defers to the state-machine guard in transition().
   */
  async vendorTransition(
    orderId: string,
    toStatus: OrderStatus,
    vendorUserId: string,
    code?: string,
  ) {
    const order = await this.findOne(orderId);
    await this.assertVendorAssigned(order, vendorUserId);

    // Collection code is held/read by the REP and typed by the vendor here to
    // confirm the rep collected the finished laundry. (All codes are generated
    // up front at payment, so there is nothing to generate at ready-for-delivery.)
    if (toStatus === OrderStatus.REP_COLLECTED) {
      if (!code || !order.collectionCode || order.collectionCode !== code.toUpperCase()) {
        throw new BadRequestException('Invalid collection verification code');
      }
    }

    const updated = await this.transition(orderId, toStatus, vendorUserId, 'vendor');
    return this.decorate(updated, 'vendor');
  }

  // ─── Uncollected / abandonment (WS4 1.6) ───────────────────────────────────────

  /** Rep records a failed delivery attempt → DELIVERY_FAILED + first uncollected notice. */
  async recordFailedDelivery(
    orderId: string,
    repUserId: string,
    note?: string,
  ) {
    const order = await this.findOne(orderId);
    await this.assertRepAssigned(order, repUserId);
    if (
      order.status !== OrderStatus.OUT_FOR_DELIVERY &&
      order.status !== OrderStatus.DELIVERY_FAILED
    ) {
      throw new BadRequestException(
        'Delivery can only be marked failed while out for delivery',
      );
    }
    await this.transition(
      orderId,
      OrderStatus.DELIVERY_FAILED,
      repUserId,
      'rep',
      note ?? 'Delivery attempt failed — customer unavailable',
    );

    const fresh = await this.findOne(orderId);
    fresh.deliveryAttempts += 1;
    const now = new Date();
    if (!fresh.firstUncollectedNoticeAt) {
      fresh.firstUncollectedNoticeAt = now;
      fresh.uncollectedNoticeCount = 1;
    }
    fresh.lastUncollectedNoticeAt = now;
    await this.orderRepository.save(fresh);

    this.notificationsService.notifyCustomerUncollected(fresh.customerId, {
      orderRef: fresh.reference,
      orderId: fresh.id,
    });
    return fresh;
  }

  /**
   * Abandonment settlement (Option A — full split). The service was fully rendered,
   * so the vendor and rep are paid their normal shares and escrow is released; the
   * customer's WashPoints are consumed (no refund). The order is marked ABANDONED
   * (not COMPLETED) so the garments are tracked for disposal. Idempotent: only acts
   * on a DELIVERY_FAILED order.
   */
  async settleAbandonment(orderId: string, triggeredBy: string | null) {
    const order = await this.findOne(orderId);
    if (order.status !== OrderStatus.DELIVERY_FAILED) {
      throw new BadRequestException(
        'Only a failed-delivery order can be abandoned',
      );
    }

    // Release escrow (service rendered).
    const escrow = await this.escrowRepository.findOne({ where: { orderId } });
    if (escrow && escrow.status !== 'released') {
      escrow.status = 'released';
      escrow.releasedAt = new Date();
      await this.escrowRepository.save(escrow);
    }

    // Pay the vendor + rep their shares (full split), if calculated.
    if (order.vendorId && (order.vendorShareWP ?? 0) > 0) {
      await this.vendorsService.creditWallet(
        order.vendorId,
        order.vendorShareWP!,
        LedgerSource.VENDOR_EARNING,
        `Order abandoned — service rendered: ${order.reference}`,
        {
          orderId,
          nairaSnapshot: order.vendorShareNairaSnapshot ?? undefined,
          reference: order.reference,
        },
      );
    }
    if (order.repId && (order.repShareWP ?? 0) > 0) {
      await this.repsService.creditWallet(
        order.repId,
        order.repShareWP!,
        LedgerSource.REP_EARNING,
        `Order abandoned — service rendered: ${order.reference}`,
        { orderId, reference: order.reference },
      );
    }

    // Mark ABANDONED (records history) and flag disposal pending.
    await this.transition(
      orderId,
      OrderStatus.ABANDONED,
      triggeredBy,
      'system',
      'Garments uncollected after notices — abandoned; escrow settled to vendor/rep (service rendered)',
    );
    const fresh = await this.findOne(orderId);
    // Credit rep transport (logistics) on top of their service share.
    const repTransport = await this.computeAndCreditRepTransport(fresh);
    fresh.platformShareWP =
      fresh.totalWP -
      (fresh.vendorShareWP ?? 0) -
      (fresh.repShareWP ?? 0) -
      repTransport;
    fresh.disposalMethod = 'pending';
    await this.orderRepository.save(fresh);
    return fresh;
  }

  /**
   * Cron helper (WS4 1.6). For orders stuck in DELIVERY_FAILED: send a 2nd notice
   * after a gap, then — once ≥2 notices have gone out and `abandonmentDays` have
   * elapsed since the first — treat the garments as abandoned (bailee duty met) and
   * settle the escrow to the vendor/rep (Option A, full split).
   */
  async sweepUncollected(): Promise<{ notices: number; abandoned: number }> {
    const config = await this.platformConfigService.getConfig();
    const abandonmentDays = config.abandonmentDays ?? 30;
    const gapDays = Math.max(1, Math.ceil(abandonmentDays / 2));
    const now = Date.now();
    const DAY = 86_400_000;

    const failed = await this.orderRepository.find({
      where: { status: OrderStatus.DELIVERY_FAILED },
    });
    let notices = 0;
    let abandoned = 0;

    for (const o of failed) {
      const first = o.firstUncollectedNoticeAt?.getTime() ?? now;
      const last = o.lastUncollectedNoticeAt?.getTime() ?? first;
      const daysSinceFirst = (now - first) / DAY;
      const daysSinceLast = (now - last) / DAY;

      if (o.uncollectedNoticeCount < 2 && daysSinceLast >= gapDays) {
        o.uncollectedNoticeCount += 1;
        o.lastUncollectedNoticeAt = new Date();
        await this.orderRepository.save(o);
        this.notificationsService.notifyCustomerUncollected(o.customerId, {
          orderRef: o.reference,
          orderId: o.id,
        });
        notices++;
      } else if (
        o.uncollectedNoticeCount >= 2 &&
        daysSinceFirst >= abandonmentDays
      ) {
        try {
          const fresh = await this.settleAbandonment(o.id, null);
          this.notificationsService.notifyCustomerOrderAbandoned(
            fresh.customerId,
            { orderRef: fresh.reference, orderId: fresh.id },
          );
          abandoned++;
        } catch {
          // leave for the next sweep / manual handling
        }
      }
    }
    return { notices, abandoned };
  }

  /** Admin records the disposal outcome of an abandoned order's garments. */
  async recordDisposal(
    orderId: string,
    adminId: string,
    method: string,
    note?: string,
  ) {
    const order = await this.findOne(orderId);
    if (order.status !== OrderStatus.ABANDONED) {
      throw new BadRequestException(
        'Only abandoned orders can record a disposal outcome',
      );
    }
    order.disposalMethod = method;
    order.disposalNote = (note ?? '').slice(0, 1000) || null;
    await this.orderRepository.save(order);
    return order;
  }

  // ─── Rep logs garment count at pickup ────────────────────────────────────────

  async logGarmentCount(
    orderId: string,
    repUserId: string,
    dto: LogGarmentCountDto,
  ) {
    const order = await this.findOne(orderId);

    // Verify the rep is assigned to this order
    if (order.repId) {
      const rep = await this.repRepository.findOne({
        where: { id: order.repId },
      });
      if (!rep || rep.userId !== repUserId) {
        throw new ForbiddenException('You are not assigned to this order');
      }
    }

    if (
      order.status !== OrderStatus.PICKED_UP &&
      order.status !== OrderStatus.WITH_VENDOR
    ) {
      throw new BadRequestException(
        'Garment count can only be logged at pickup',
      );
    }

    // Resolve the log into structured, priced lines. Each line is priced against
    // the ORDER'S vendor: their own approved price if they have one for the item,
    // otherwise the system average, floored at the item's admin base price, with
    // the gap recorded.
    const { lines, totalNaira, totalWP, unpriced } =
      await this.resolveAndPriceGarmentLog(order.vendorId!, dto);

    const config = await this.platformConfigService.getConfig();

    const vendorShareWP = totalWP;
    const vendorShareNairaSnapshot = totalNaira;
    // Rep share = the wash-rep commission baked into the price (the charge funds the
    // rep). Falls back to the legacy flat repSharePercent for pre-catalogue orders.
    const snapCharges = (order.pricingSnapshot as any).charges;
    const repShareWP =
      snapCharges?.commissionWP != null
        ? snapCharges.commissionWP
        : Math.floor(order.totalWP * (config.repSharePercent / 100));
    const transportWP = (order.pricingSnapshot as any).transportWP ?? 0;
    const platformShareWP =
      order.totalWP - vendorShareWP - repShareWP - transportWP;

    order.garmentLog = { lines };
    order.vendorShareWP = vendorShareWP;
    order.vendorShareNairaSnapshot = vendorShareNairaSnapshot;
    order.repShareWP = repShareWP;
    order.platformShareWP = Math.max(0, platformShareWP);
    order.unpricedGarmentTypes = unpriced.length
      ? unpriced.map((u) => u.name)
      : null;

    await this.orderRepository.save(order);

    // Order history: a non-transition audit note so the unpriced situation is
    // visible in the order's timeline (to admin and vendor).
    const itemCount = lines.reduce((s, l) => s + l.count, 0);
    const unpricedNames = unpriced.map((u) => u.name);
    const historyNote = unpriced.length
      ? `Garments logged (${itemCount} item${itemCount === 1 ? '' : 's'}). Vendor has no price for: ${unpricedNames.join(', ')} — system average (floored at the item's base price) used for ${unpriced.length > 1 ? 'those items' : 'that item'}.`
      : `Garments logged (${itemCount} item${itemCount === 1 ? '' : 's'}).`;
    await this.statusHistoryRepository.save(
      this.statusHistoryRepository.create({
        orderId: order.id,
        fromStatus: order.status,
        toStatus: order.status,
        triggeredBy: repUserId,
        triggeredByRole: 'rep',
        note: historyNote.slice(0, 1000),
      }),
    );

    // Notify the vendor (full list, unpriced flagged inline) + the admin (only
    // when the vendor was missing a price for something). Fire-and-forget.
    if (order.vendorId) {
      this.notificationsService.notifyVendorGarmentsLogged({
        vendorId: order.vendorId,
        orderRef: order.reference,
        entries: lines.map((l) => ({
          name: l.name,
          count: l.count,
          unpriced: !l.pricedByVendor,
        })),
        unpricedNames,
        earningNaira: vendorShareNairaSnapshot,
      });
      if (unpriced.length) {
        this.notificationsService.notifyAdminOrderUnpricedItems({
          vendorId: order.vendorId,
          orderRef: order.reference,
          unpricedNames,
        });
      }
    }

    // NOTE: logging does NOT move the order to WITH_VENDOR. Garments may be
    // logged at one location and physically handed to the vendor elsewhere —
    // the rep marks the handover separately via markWithVendor().
    return {
      // Scope codes to the rep; surface the unpriced items alongside.
      ...this.decorate(order, 'rep'),
      unpricedItems: unpriced,
    };
  }

  // ─── Rep marks the order handed to the vendor ───────────────────────────────

  async markWithVendor(orderId: string, repUserId: string, code: string) {
    const order = await this.findOne(orderId);
    await this.assertRepAssigned(order, repUserId);

    // The earnings split (from the garment log) must exist first — garments are
    // logged, then the batch is handed to the vendor.
    if (
      !order.vendorShareWP ||
      !order.repShareWP ||
      order.platformShareWP == null
    ) {
      throw new BadRequestException(
        'Log the garment count before marking the order as with the vendor.',
      );
    }

    // Drop-off code is held/read by the VENDOR and typed by the rep here.
    if (!order.dropoffCode || order.dropoffCode !== code.toUpperCase()) {
      throw new BadRequestException('Invalid drop-off verification code');
    }

    // The state-machine guard allows this only from PICKED_UP → WITH_VENDOR.
    const updated = await this.transition(orderId, OrderStatus.WITH_VENDOR, repUserId, 'rep');
    return this.decorate(updated, 'rep');
  }

  // ─── Complete order & release escrow ─────────────────────────────────────────

  /**
   * Compute the actual transport (customer↔assigned-vendor round trip) and credit
   * the rep `min(actual, estimate)` as logistics comp — on top of their service
   * share. Mutates the order's transport fields (caller saves). If the vendor has
   * no coordinates, the actual falls back to the estimate so the rep isn't
   * shortchanged and the platform never pays more than the customer was charged.
   */
  private async computeAndCreditRepTransport(order: Order): Promise<number> {
    const estimate = order.transportEstimateWp ?? 0;
    if (!order.repId || estimate <= 0) {
      order.actualTransportWp = order.actualTransportWp ?? estimate;
      order.repTransportWp = 0;
      return 0;
    }

    let actual = estimate; // fallback when vendor coords are missing
    if (
      order.vendorId &&
      order.pickupLatitude != null &&
      order.pickupLongitude != null
    ) {
      const vendor = await this.vendorRepository.findOne({
        where: { id: order.vendorId },
      });
      if (vendor?.latitude != null && vendor?.longitude != null) {
        const res = await this.transportService.actualForVendor(
          { lat: order.pickupLatitude, lng: order.pickupLongitude },
          { lat: vendor.latitude, lng: vendor.longitude },
        );
        actual = res.transportWp;
      }
    }

    const repTransport = this.transportService.repTransportWp(actual, estimate);
    order.actualTransportWp = actual;
    order.repTransportWp = repTransport;

    if (repTransport > 0) {
      await this.repsService.creditWallet(
        order.repId,
        repTransport,
        LedgerSource.REP_TRANSPORT,
        `Transport (logistics) — order ${order.reference}`,
        { orderId: order.id, reference: order.reference },
      );
    }
    return repTransport;
  }

  /**
   * Settlement for a completed logistics leg: release escrow, pay the rep the leg
   * transport, and keep the platform mobility fee. No vendor payout, no garment split.
   */
  private async settleLogisticsLeg(
    order: Order,
    triggeredBy: string | null,
    role: 'customer' | 'system' | 'admin',
  ) {
    const repTransport = order.transportEstimateWp ?? 0;
    const settled = await this.dataSource.transaction(async (manager) => {
      const escrow = await this.escrowRepository.findOne({
        where: { orderId: order.id },
      });
      if (escrow) {
        escrow.status = 'released';
        escrow.releasedAt = new Date();
        await manager.save(escrow);
      }

      if (order.repId && repTransport > 0) {
        await this.repsService.creditWallet(
          order.repId,
          repTransport,
          LedgerSource.REP_TRANSPORT,
          `Logistics transport — ${order.reference}`,
          { orderId: order.id, reference: order.reference },
        );
      }

      order.actualTransportWp = repTransport;
      order.repTransportWp = repTransport;
      order.platformShareWP = Math.max(0, order.totalWP - repTransport); // = the mobility fee
      order.status = OrderStatus.COMPLETED;
      order.completedAt = new Date();
      await manager.save(order);

      await manager.save(
        manager.create(OrderStatusHistory, {
          orderId: order.id,
          fromStatus: OrderStatus.DELIVERED,
          toStatus: OrderStatus.COMPLETED,
          triggeredBy,
          triggeredByRole: role,
          note: 'Logistics leg completed',
        }),
      );

      return order;
    });

    // Generate the logistics receipts (requester invoice + rep + platform).
    this.receiptsService.generateForOrderSafe(settled.id);

    return settled;
  }

  async completeOrder(
    orderId: string,
    triggeredBy: string | null,
    role: 'customer' | 'system' | 'admin',
  ) {
    const order = await this.findOne(orderId);

    if (order.status !== OrderStatus.DELIVERED) {
      throw new BadRequestException(
        'Order must be in delivered status to complete',
      );
    }

    // Logistics legs settle differently: no washing, no vendor payout — the rep is
    // paid the leg transport and the platform keeps the mobility fee.
    if (isLogisticsFlow(order.flow)) {
      return this.settleLogisticsLeg(order, triggeredBy, role);
    }

    if (
      !order.vendorShareWP ||
      !order.repShareWP ||
      order.platformShareWP == null
    ) {
      throw new BadRequestException(
        'Earnings split not yet calculated — garment count must be logged first',
      );
    }

    const completed = await this.dataSource.transaction(async (manager) => {
      // Release escrow
      const escrow = await this.escrowRepository.findOne({
        where: { orderId },
      });
      if (escrow) {
        escrow.status = 'released';
        escrow.releasedAt = new Date();
        await manager.save(escrow);
      }

      // Credit vendor wallet
      if (order.vendorId && order.vendorShareWP! > 0) {
        await this.vendorsService.creditWallet(
          order.vendorId,
          order.vendorShareWP!,
          LedgerSource.VENDOR_EARNING,
          `Order completion: ${order.reference}`,
          {
            orderId,
            nairaSnapshot: order.vendorShareNairaSnapshot ?? undefined,
            reference: order.reference,
          },
        );
      }

      // Credit rep pseudo-wallet
      if (order.repId && order.repShareWP! > 0) {
        await this.repsService.creditWallet(
          order.repId,
          order.repShareWP!,
          LedgerSource.REP_EARNING,
          `Order completion: ${order.reference}`,
          { orderId, reference: order.reference },
        );
      }

      // Credit rep transport (logistics) on top of their service share, and record it.
      const repTransport = await this.computeAndCreditRepTransport(order);
      order.platformShareWP =
        order.totalWP -
        (order.vendorShareWP ?? 0) -
        (order.repShareWP ?? 0) -
        repTransport;

      // Mark completed
      order.status = OrderStatus.COMPLETED;
      order.completedAt = new Date();
      await manager.save(order);

      await manager.save(
        manager.create(OrderStatusHistory, {
          orderId,
          fromStatus: OrderStatus.DELIVERED,
          toStatus: OrderStatus.COMPLETED,
          triggeredBy,
          triggeredByRole: role,
          note:
            role === 'system'
              ? 'Auto-completed after 24h'
              : 'Customer confirmed delivery',
        }),
      );

      // Fire completion notifications (fire-and-forget)
      this.notificationsService.notifyOrderCompleted({
        customerId: order.customerId,
        vendorId: order.vendorId,
        repId: order.repId,
        orderRef: order.reference,
        vendorShareWP: order.vendorShareWP ?? 0,
        repShareWP: order.repShareWP ?? 0,
        nairaEquivalent: order.vendorShareNairaSnapshot ?? 0,
      });

      // Referral: a completed order is the customer-leg unlock trigger (fire-and-forget).
      this.referralsService
        .onRefereeQualified(order.customerId, 'customer', {
          wp: order.totalWP,
          ngn: order.nairaEquivalentSnapshot ?? 0,
        })
        .catch((err) =>
          this.logger.error(`Referral unlock (order) failed: ${err.message}`),
        );

      return order;
    });

    // Generate the four settlement receipts now that all splits are final
    // (fire-and-forget — never fail completion over an image render).
    this.receiptsService.generateForOrderSafe(completed.id);

    return completed;
  }

  // ─── Draft expiry ─────────────────────────────────────────────────────────────

  /**
   * Cancel draft orders (PENDING_PAYMENT) that have sat unpaid past the configured
   * window (default 24h from creation). No wallet/escrow to unwind — a draft was
   * never charged — so this just flips status and records history. Returns the count.
   */
  async expireStaleDrafts(): Promise<number> {
    const cfg = await this.platformConfigService.getConfig();
    const hours = cfg.draftOrderExpiryHours ?? 24;
    const cutoff = new Date(Date.now() - hours * 3600_000);

    const stale = await this.orderRepository.find({
      where: {
        status: OrderStatus.PENDING_PAYMENT,
        createdAt: LessThan(cutoff),
      },
    });
    if (stale.length === 0) return 0;

    for (const order of stale) {
      await this.dataSource.transaction(async (manager) => {
        order.status = OrderStatus.CANCELLED;
        order.cancelledAt = new Date();
        order.cancellationReason =
          'Draft expired — payment not confirmed in time';
        await manager.save(order);

        await manager.save(
          manager.create(OrderStatusHistory, {
            orderId: order.id,
            fromStatus: OrderStatus.PENDING_PAYMENT,
            toStatus: OrderStatus.CANCELLED,
            triggeredBy: null,
            triggeredByRole: 'system',
            note: 'Draft expired — payment not confirmed in time',
          }),
        );
      });
    }
    return stale.length;
  }

  // ─── Cancel order ─────────────────────────────────────────────────────────────

  async cancelOrder(orderId: string, customerId: string, reason: string) {
    const order = await this.findOne(orderId);

    // Only customer's own orders
    if (order.customerId !== customerId)
      throw new ForbiddenException('Access denied');

    // Cannot cancel once the rep has collected the clothes (derived from the state machine).
    if (!CANCELLABLE_STATUSES.includes(order.status)) {
      throw new BadRequestException('Order cannot be cancelled at this stage');
    }

    return this.applyCancellation(order, customerId, 'customer', reason);
  }

  /**
   * Admin-initiated cancellation (logistics ops). Same money semantics as a customer
   * cancel — the payer (order.customerId) is refunded and escrow released when the leg
   * was already paid — but it bypasses the ownership check and is attributed to the
   * admin in the status history for audit. Callers must restrict this to the flows and
   * stages they intend (e.g. logistics legs before pickup).
   */
  async adminCancelOrder(orderId: string, adminId: string, reason: string) {
    const order = await this.findOne(orderId);
    if (!CANCELLABLE_STATUSES.includes(order.status)) {
      throw new BadRequestException('Order cannot be cancelled at this stage');
    }
    return this.applyCancellation(order, adminId, 'admin', reason);
  }

  /**
   * Shared cancellation body. Refunds the payer's wallet and releases escrow when the
   * order was paid (funds were held), marks the order cancelled, kills live broadcasts,
   * and records an audit entry attributed to the actor. The refund always goes to the
   * order's payer (order.customerId), never to whoever triggered the cancel.
   */
  private async applyCancellation(
    order: Order,
    actorId: string,
    actorRole: 'customer' | 'admin',
    reason: string,
  ) {
    const orderId = order.id;
    const payerUserId = order.customerId;
    const fromStatus = order.status;

    // A draft (PENDING_PAYMENT) order was never debited — cancelling it must not
    // refund anything. Only a paid order (funds held in escrow) gets refunded.
    const wasPaid = fromStatus !== OrderStatus.PENDING_PAYMENT;

    const cancelled = await this.dataSource.transaction(async (manager) => {
      if (wasPaid) {
        // Refund the payer's wallet
        const wallet = await this.walletRepository.findOne({
          where: { userId: payerUserId },
        });
        if (wallet) {
          const balanceBefore = wallet.balance;
          wallet.balance += order.totalWP;
          await manager.save(wallet);

          await manager.save(
            manager.create(LedgerEntry, {
              walletId: wallet.id,
              userId: payerUserId,
              type: 'credit',
              amount: order.totalWP,
              balanceBefore,
              balanceAfter: wallet.balance,
              source: LedgerSource.CANCELLATION_REFUND,
              conversionRateId: null,
              conversionRateSnapshot: null,
              reference: order.reference,
              description: `Refund for cancelled order: ${order.reference}`,
              metadata: null,
              vaultId: null,
              fiatAmountKobo: null,
              fiatCurrency: null,
            }),
          );
        }

        // Release escrow
        const escrow = await this.escrowRepository.findOne({
          where: { orderId },
        });
        if (escrow) {
          escrow.status = 'refunded';
          escrow.releasedAt = new Date();
          await manager.save(escrow);
        }
      }

      // Mark cancelled
      order.status = OrderStatus.CANCELLED;
      order.cancelledAt = new Date();
      order.cancellationReason = reason;
      await manager.save(order);

      // Kill any live assignment offers so reps/vendors stop seeing this order
      // and the expiry cron never tries to re-broadcast a cancelled order.
      await manager
        .createQueryBuilder()
        .update(AssignmentBroadcast)
        .set({ status: 'cancelled' })
        .where(`order_id = :orderId AND status = 'pending'`, { orderId })
        .execute();

      await manager.save(
        manager.create(OrderStatusHistory, {
          orderId,
          fromStatus,
          toStatus: OrderStatus.CANCELLED,
          triggeredBy: actorId,
          triggeredByRole: actorRole,
          note: reason,
        }),
      );

      // Fire cancellation notification (fire-and-forget)
      this.notificationsService.notifyOrderCancelled({
        customerId: payerUserId,
        orderRef: order.reference,
        totalWP: order.totalWP,
      });

      return order;
    });

    return cancelled;
  }

  // ─── Rate order ───────────────────────────────────────────────────────────────

  async rateOrder(orderId: string, customerId: string, dto: RateOrderDto) {
    const order = await this.findOne(orderId);

    if (order.customerId !== customerId)
      throw new ForbiddenException('Access denied');
    if (
      order.status !== OrderStatus.DELIVERED &&
      order.status !== OrderStatus.COMPLETED
    ) {
      throw new BadRequestException(
        'Can only rate delivered or completed orders',
      );
    }
    if (order.ratedAt)
      throw new BadRequestException('This order has already been rated');

    const event = this.ratingEventRepository.create({
      orderId,
      customerId,
      repId: order.repId,
      vendorId: order.vendorId,
      repScore: dto.repScore ?? null,
      vendorScore: dto.vendorScore ?? null,
      comment: dto.comment ?? null,
    });
    await this.ratingEventRepository.save(event);

    // Update rolling 30-day averages
    if (dto.repScore && order.repId) {
      await this.updateRepRating(order.repId);
    }
    if (dto.vendorScore && order.vendorId) {
      await this.updateVendorRating(order.vendorId);
    }

    order.ratedAt = new Date();
    await this.orderRepository.save(order);

    return event;
  }

  // ─── Get status history ───────────────────────────────────────────────────────

  async getStatusHistory(orderId: string) {
    return this.statusHistoryRepository.find({
      where: { orderId },
      order: { createdAt: 'ASC' },
    });
  }

  // ─── Vendor share calculation ─────────────────────────────────────────────────

  /**
   * Resolve a rep's garment log into structured, priced lines. Every line is
   * priced against the ORDER'S vendor:
   *  - if the vendor has an approved price for the item → 100% of that price
   *    ("pricedByVendor");
   *  - if not → the system arithmetic mean across other vendors, and the item is
   *    recorded as `unpriced` (flagged to vendor + admin + order history).
   *
   * Prefers the item-based `items` payload (ids validated against the catalogue);
   * falls back to the legacy free-text `garmentLog` map (garment-type match).
   * Both paths return the same structured shape.
   */
  private async resolveAndPriceGarmentLog(
    vendorId: string,
    dto: LogGarmentCountDto,
  ): Promise<{
    lines: GarmentLogLine[];
    totalNaira: number;
    totalWP: number;
    unpriced: { itemId: string | null; name: string }[];
  }> {
    const activePricing = await this.vendorsService.getActivePricing(vendorId);
    const rate = await this.pricingService.getActiveConversionRate();
    // Drift Option 2: mint at the rate LOCKED on the vendor's active sheet at
    // approval (falls back to the live rate for pre-lock legacy sheets).
    const pointsPerUnit =
      activePricing?.pointsPerUnitSnapshot ?? rate.pointsPerUnit;

    const liveItems = (activePricing?.items ?? []).filter((i) =>
      isPriceItemLive(i),
    );

    // ── Preferred: item-based log (validate ids against the catalogue) ──────────
    if (dto.items?.length) {
      const ids = dto.items.map((i) => i.itemId);
      const catalogueItems = await this.catalogueService.getItemsByIds(ids);
      const byId = new Map(catalogueItems.map((c) => [c.id, c]));
      const missing = [...new Set(ids)].filter((id) => !byId.has(id));
      if (missing.length) {
        throw new BadRequestException(
          `Unknown catalogue item id(s): ${missing.join(', ')}`,
        );
      }

      const vendorPriceByItem = new Map<string, number>();
      for (const item of liveItems) {
        if (item.itemId && item.priceNaira > 0)
          vendorPriceByItem.set(item.itemId, item.priceNaira);
      }

      const lines: GarmentLogLine[] = [];
      const unpriced: { itemId: string | null; name: string }[] = [];
      let totalNaira = 0;
      for (const entry of dto.items) {
        const cat = byId.get(entry.itemId)!;
        let unit = vendorPriceByItem.get(entry.itemId);
        const pricedByVendor = unit != null && unit > 0;
        if (!pricedByVendor) {
          // Vendor hasn't priced it → pay the system arithmetic mean, floored at the
          // item's admin base price so a completed order never earns ₦0. Flag the gap.
          const mean = await this.vendorsService.averageLivePriceForItem(
            entry.itemId,
            vendorId,
          );
          const floor = cat.floorPriceNgn ?? 0;
          unit = Math.max(mean ?? 0, floor);
          unpriced.push({ itemId: entry.itemId, name: cat.name });
        }
        totalNaira += (unit ?? 0) * entry.count;
        lines.push({
          itemId: entry.itemId,
          name: cat.name,
          count: entry.count,
          unitPriceNaira: unit ?? 0,
          pricedByVendor,
        });
      }
      return {
        lines,
        totalNaira,
        totalWP: Math.round(totalNaira * pointsPerUnit),
        unpriced,
      };
    }

    // ── Legacy: free-text { garmentType: count } map ────────────────────────────
    const typeEntries = Object.entries(dto.garmentLog ?? {}).filter(
      ([, c]) => Number(c) > 0,
    );
    if (!typeEntries.length) {
      throw new BadRequestException('Log at least one garment item.');
    }
    const vendorPriceByType = new Map<string, number>();
    for (const item of liveItems)
      vendorPriceByType.set(item.garmentType, item.priceNaira);

    const lines: GarmentLogLine[] = [];
    const unpriced: { itemId: string | null; name: string }[] = [];
    let totalNaira = 0;
    for (const [type, countRaw] of typeEntries) {
      const count = Number(countRaw);
      let unit = vendorPriceByType.get(type);
      const pricedByVendor = unit != null && unit > 0;
      if (!pricedByVendor) {
        unit =
          (await this.vendorsService.averageLivePriceForGarment(
            type,
            vendorId,
          )) ?? 0;
        unpriced.push({ itemId: null, name: type });
      }
      totalNaira += (unit ?? 0) * count;
      lines.push({
        itemId: null,
        name: type,
        count,
        unitPriceNaira: unit ?? 0,
        pricedByVendor,
      });
    }
    return {
      lines,
      totalNaira,
      totalWP: Math.round(totalNaira * pointsPerUnit),
      unpriced,
    };
  }

  // ─── Rating recalculation ─────────────────────────────────────────────────────

  private async updateRepRating(repId: string) {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const result = await this.ratingEventRepository
      .createQueryBuilder('r')
      .select('AVG(r.repScore)', 'avg')
      .addSelect('COUNT(r.id)', 'count')
      .where('r.repId = :repId', { repId })
      .andWhere('r.submittedAt >= :since', { since: thirtyDaysAgo })
      .andWhere('r.repScore IS NOT NULL')
      .getRawOne();

    const rep = await this.repRepository.findOne({ where: { id: repId } });
    if (!rep) return;

    rep.rating = parseFloat(result.avg ?? '0');
    rep.ratingCount = (rep.ratingCount ?? 0) + 1;

    // Check if below threshold — only notify on the false→true transition.
    const config = await this.platformConfigService.getConfig();
    const wasFlagged = rep.flaggedForReview;
    if (rep.rating < config.lowRatingThreshold && rep.rating > 0) {
      rep.flaggedForReview = true;
      rep.flaggedAt = new Date();
    }

    await this.repRepository.save(rep);

    if (!wasFlagged && rep.flaggedForReview) {
      this.notificationsService.notifyRepFlaggedForReview({
        repId: rep.id,
        rating: rep.rating,
      });
    }
  }

  private async updateVendorRating(vendorId: string) {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const result = await this.ratingEventRepository
      .createQueryBuilder('r')
      .select('AVG(r.vendorScore)', 'avg')
      .addSelect('COUNT(r.id)', 'count')
      .where('r.vendorId = :vendorId', { vendorId })
      .andWhere('r.submittedAt >= :since', { since: thirtyDaysAgo })
      .andWhere('r.vendorScore IS NOT NULL')
      .getRawOne();

    const vendor = await this.vendorRepository.findOne({
      where: { id: vendorId },
    });
    if (!vendor) return;

    vendor.rating = parseFloat(result.avg ?? '0');
    vendor.ratingCount = (vendor.ratingCount ?? 0) + 1;
    await this.vendorRepository.save(vendor);
  }

  // ─── Reference generator ──────────────────────────────────────────────────────

  private async generateReference(): Promise<string> {
    const date = new Date();
    const dateStr = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
    const count = await this.orderRepository.count();
    const seq = String(count + 1).padStart(6, '0');
    return `WM-ORD-${dateStr}-${seq}`;
  }

  private generateVerificationCode(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const length = 4;

    return Array.from({ length }, () => chars[randomInt(chars.length)]).join(
      '',
    );
  }
}
