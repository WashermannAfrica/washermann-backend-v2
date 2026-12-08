import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, In, LessThan, Not, Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { Rep } from '../../database/entities/rep.entity';
import { Vendor } from '../../database/entities/vendor.entity';
import { Order, isLogisticsFlow } from '../../database/entities/order.entity';
import { AssignmentBroadcast } from '../../database/entities/assignment-broadcast.entity';
import { OrderStatusHistory } from '../../database/entities/order-status-history.entity';
import { OrderStatus } from '../../common/enums/order-status.enum';
import { RepStatus } from '../../common/enums/rep-status.enum';
import { VendorVerificationStatus } from '../../common/enums/vendor-verification-status.enum';
import { AreasService } from '../areas/areas.service';
import { OrdersService } from '../orders/orders.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AssignmentGateway } from './assignment.gateway';
import { PlatformConfigService } from '../platform-config/platform-config.service';
import {
  AssignmentScoringConfig,
  DEFAULT_ASSIGNMENT_SCORING,
} from '../../database/entities/platform-config.entity';
import {
  GeoPoint,
  haversineKm,
  proximityScore,
} from './assignment-scoring.util';

/** Priority score for a rep or vendor candidate */
interface ScoredCandidate {
  id: string;
  score: number;
  /** Fairness bucket [0,1] — used to reserve one broadcast slot for the most-starved candidate. */
  fairness: number;
}

/**
 * A ranked rep candidate shown to an admin for manual assignment. Carries the
 * transparency fields the broadcast engine hides (distance, open load, why the
 * engine would or would not auto-pick this rep) so a human can make the call.
 */
export interface RepSuggestion {
  repId: string;
  name: string | null;
  phone: string | null;
  rating: number;
  /** On duty right now. */
  isAvailable: boolean;
  /** Open (non-terminal) orders currently held. */
  openOrders: number;
  /** At or over the configured load cap — the broadcast would skip this rep. */
  atLoadCap: boolean;
  /** Serves the order's own area (vs only an adjacent one). */
  inPrimaryArea: boolean;
  /** Km from the rep's saved operating location to the pickup; null if either is unknown. */
  distanceKm: number | null;
  locationLabel: string | null;
  /** Composite assignment score (same formula the broadcast ranks by). */
  score: number;
  /** True when the broadcast engine would include this rep (available, in area, under cap). */
  eligible: boolean;
}

/** Statuses that no longer occupy a provider (for open-load counting). */
const OPEN_LOAD_TERMINAL = ['completed', 'cancelled', 'delivered'];

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

@Injectable()
export class AssignmentService {
  private readonly logger = new Logger(AssignmentService.name);

  constructor(
    @InjectRepository(Rep)
    private repRepository: Repository<Rep>,

    @InjectRepository(Vendor)
    private vendorRepository: Repository<Vendor>,

    @InjectRepository(Order)
    private orderRepository: Repository<Order>,

    @InjectRepository(AssignmentBroadcast)
    private broadcastRepository: Repository<AssignmentBroadcast>,

    @InjectRepository(OrderStatusHistory)
    private statusHistoryRepository: Repository<OrderStatusHistory>,

    private areasService: AreasService,
    // forwardRef: OrdersModule ↔ AssignmentModule cycle (placeOrder auto-starts assignment).
    @Inject(forwardRef(() => OrdersService))
    private ordersService: OrdersService,
    private notificationsService: NotificationsService,
    private configService: ConfigService,
    private platformConfigService: PlatformConfigService,
    private assignmentGateway: AssignmentGateway,
  ) {}

  /**
   * A rep's or vendor's own assignment offers — a pullable queue so they aren't
   * blind if a push/SMS never lands. `pending` = live offers awaiting response;
   * `history` = everything they responded to, missed, or that expired.
   */
  async myRequests(userId: string, targetType: 'rep' | 'vendor') {
    const entity =
      targetType === 'rep'
        ? await this.repRepository.findOne({ where: { userId } })
        : await this.vendorRepository.findOne({ where: { userId } });
    if (!entity) throw new NotFoundException(`${targetType} profile not found`);

    const rows = await this.broadcastRepository.find({
      where: { targetType, targetId: entity.id },
      order: { createdAt: 'DESC' },
      take: 100,
    });
    const orderIds = [...new Set(rows.map((r) => r.orderId))];
    const orders = orderIds.length
      ? await this.orderRepository.find({ where: { id: In(orderIds) } })
      : [];
    const byId = new Map(orders.map((o) => [o.id, o]));
    const now = Date.now();
    const broadcastingStatus =
      targetType === 'rep'
        ? OrderStatus.BROADCASTING_REP
        : OrderStatus.BROADCASTING_VENDOR;

    const isLiveOffer = (b: AssignmentBroadcast) =>
      b.status === 'pending' &&
      (!b.expiresAt || new Date(b.expiresAt).getTime() > now) &&
      byId.get(b.orderId)?.status === broadcastingStatus;

    const shape = (b: AssignmentBroadcast) => {
      const o = byId.get(b.orderId);
      return {
        broadcastId: b.id,
        orderId: b.orderId,
        reference: o?.reference ?? null,
        broadcastStatus: b.status,
        batchNumber: b.batchNumber,
        expiresAt: b.expiresAt,
        respondedAt: b.respondedAt,
        createdAt: b.createdAt,
        orderStatus: o?.status ?? null,
        scheduledPickupAt: o?.scheduledPickupAt ?? null,
        pickupAddress: o?.pickupAddress ?? null,
      };
    };

    return {
      pending: rows.filter(isLiveOffer).map(shape),
      history: rows.filter((b) => !isLiveOffer(b)).map(shape),
    };
  }

  /**
   * Rep declines an offer: mark it, and if that was the batch's LAST live offer,
   * immediately broadcast the next batch instead of waiting out the window.
   */
  async repDeclines(
    orderId: string,
    repUserId: string,
  ): Promise<{ declined: boolean }> {
    const rep = await this.repRepository.findOne({
      where: { userId: repUserId },
    });
    if (!rep) return { declined: false };

    const broadcast = await this.broadcastRepository.findOne({
      where: {
        orderId,
        targetId: rep.id,
        targetType: 'rep',
        status: 'pending',
      },
    });
    if (!broadcast) return { declined: false };

    broadcast.status = 'declined';
    broadcast.respondedAt = new Date();
    await this.broadcastRepository.save(broadcast);

    await this.advanceBatchIfExhausted(orderId, 'rep', broadcast.batchNumber);
    return { declined: true };
  }

  /** Vendor declines an offer — same fast-forward semantics as repDeclines. */
  async vendorDeclines(
    orderId: string,
    vendorUserId: string,
  ): Promise<{ declined: boolean }> {
    const vendor = await this.vendorRepository.findOne({
      where: { userId: vendorUserId },
    });
    if (!vendor) return { declined: false };

    const broadcast = await this.broadcastRepository.findOne({
      where: {
        orderId,
        targetId: vendor.id,
        targetType: 'vendor',
        status: 'pending',
      },
    });
    if (!broadcast) return { declined: false };

    broadcast.status = 'declined';
    broadcast.respondedAt = new Date();
    await this.broadcastRepository.save(broadcast);

    await this.advanceBatchIfExhausted(
      orderId,
      'vendor',
      broadcast.batchNumber,
    );
    return { declined: true };
  }

  /** When every offer in the current batch is resolved, move to the next batch now. */
  private async advanceBatchIfExhausted(
    orderId: string,
    targetType: 'rep' | 'vendor',
    batchNumber: number,
  ) {
    const stillPending = await this.broadcastRepository.count({
      where: { orderId, targetType, status: 'pending' },
    });
    if (stillPending > 0) return;

    const order = await this.orderRepository.findOne({
      where: { id: orderId },
    });
    const expectedStatus =
      targetType === 'rep'
        ? OrderStatus.BROADCASTING_REP
        : OrderStatus.BROADCASTING_VENDOR;
    if (!order || order.status !== expectedStatus) return;

    this.logger.log(
      `Order ${orderId}: batch ${batchNumber} fully declined — advancing ${targetType} broadcast`,
    );
    if (targetType === 'rep') {
      await this.broadcastReps(orderId, order.areaId, batchNumber + 1);
    } else {
      await this.broadcastVendors(orderId, order.areaId, batchNumber + 1);
    }
  }

  // ─── Broadcast batch size / window from ENV ───────────────────────────────────

  private get broadcastN(): number {
    return this.configService.get<number>('ASSIGNMENT_BROADCAST_N') ?? 3;
  }
  private get windowSeconds(): number {
    return this.configService.get<number>('ASSIGNMENT_WINDOW_SECONDS') ?? 90;
  }

  // ─── Start rep assignment for an order ───────────────────────────────────────

  async startRepAssignment(orderId: string): Promise<void> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
    });
    if (!order || order.status !== OrderStatus.PAID) return;

    await this.ordersService.transition(
      orderId,
      OrderStatus.BROADCASTING_REP,
      null,
      'system',
    );
    await this.broadcastReps(orderId, order.areaId, 1);
  }

  // ─── Broadcast reps in a batch ────────────────────────────────────────────────

  async broadcastReps(
    orderId: string,
    areaId: string,
    batchNumber: number,
  ): Promise<void> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
    });
    if (!order) return;

    // Get already-notified rep IDs
    const notified = await this.broadcastRepository.find({
      where: { orderId, targetType: 'rep' },
      select: ['targetId'],
    });
    const notifiedIds = notified.map((b) => b.targetId);

    // Pickup point for the proximity term — null when the order has no coords,
    // in which case every candidate scores a neutral proximity (see computeRepScore).
    const pickup: GeoPoint | null =
      order.pickupLatitude != null && order.pickupLongitude != null
        ? { lat: order.pickupLatitude, lng: order.pickupLongitude }
        : null;

    // Score available reps in the area
    const candidates = await this.scoreReps(areaId, notifiedIds, pickup);

    if (candidates.length === 0) {
      // Try adjacent areas
      const area = await this.areasService.findOne(areaId);
      for (const adjacentId of area.adjacentAreaIds) {
        const adjacentCandidates = await this.scoreReps(
          adjacentId,
          notifiedIds,
          pickup,
        );
        if (adjacentCandidates.length > 0) {
          await this.broadcastReps(orderId, adjacentId, batchNumber);
          return;
        }
      }

      // All areas exhausted — escalate to admin
      this.logger.warn(
        `Order ${orderId}: No available reps found in any area — escalating`,
      );
      await this.statusHistoryRepository.save(
        this.statusHistoryRepository.create({
          orderId,
          fromStatus: order.status,
          toStatus: order.status,
          triggeredBy: null,
          triggeredByRole: 'system',
          note: 'No available reps found in any area — requires manual admin assignment',
        }),
      );
      // Notify admin
      this.notificationsService.notifyNoRepsAvailableAdmin({
        orderRef: order.reference,
        areaName: areaId,
        orderId,
      });
      return;
    }

    // Take top N
    const batch = candidates.slice(0, this.broadcastN);
    const expiresAt = new Date(Date.now() + this.windowSeconds * 1000);

    for (const candidate of batch) {
      const record = this.broadcastRepository.create({
        orderId,
        targetType: 'rep',
        targetId: candidate.id,
        batchNumber,
        priorityScore: candidate.score,
        status: 'pending',
        expiresAt,
      });
      await this.broadcastRepository.save(record);
    }

    this.logger.log(
      `Order ${orderId}: Broadcasting to ${batch.length} reps (batch ${batchNumber}), window: ${this.windowSeconds}s`,
    );

    // Notify each rep
    const scheduledPickupAt = order.scheduledPickupAt
      ? new Date(order.scheduledPickupAt).toLocaleString('en-NG', {
          dateStyle: 'medium',
          timeStyle: 'short',
        })
      : '';
    for (const candidate of batch) {
      this.notificationsService.notifyAssignmentBroadcastRep({
        repId: candidate.id,
        orderRef: order.reference,
        pickupAddress: order.pickupAddress,
        scheduledPickupAt,
        orderId,
      });
      // Foreground accelerator: nudge the rep's app to refresh its pending queue now
      // instead of on its next fallback poll. FCM (above) still covers the background.
      this.assignmentGateway.emitRepRequestNew(candidate.id, {
        orderId,
        orderRef: order.reference,
        expiresAt,
      });
    }
  }

  // ─── Rep accepts assignment ───────────────────────────────────────────────────

  async repAccepts(orderId: string, repUserId: string): Promise<Order | null> {
    // Callers authenticate as the USER — resolve their rep profile first.
    const rep = await this.repRepository.findOne({
      where: { userId: repUserId },
    });
    if (!rep) return null;
    const repId = rep.id;
    const broadcast = await this.broadcastRepository.findOne({
      where: { orderId, targetId: repId, targetType: 'rep', status: 'pending' },
    });
    if (!broadcast) return null;
    if (broadcast.expiresAt && broadcast.expiresAt < new Date()) return null;

    const order = await this.orderRepository.findOne({
      where: { id: orderId },
    });
    if (!order || order.status !== OrderStatus.BROADCASTING_REP) return null;

    // Mark this broadcast as accepted
    broadcast.status = 'accepted';
    broadcast.respondedAt = new Date();
    await this.broadcastRepository.save(broadcast);

    // Capture the other reps still holding a live offer, before we cancel them, so
    // we can push each a "removed" signal and let their app drop the card instantly.
    const supersededReps = await this.broadcastRepository.find({
      where: {
        orderId,
        targetType: 'rep',
        status: 'pending',
        id: Not(broadcast.id),
      },
      select: ['targetId'],
    });

    // Cancel all other pending broadcasts for this order (rep targets)
    await this.broadcastRepository
      .createQueryBuilder()
      .update(AssignmentBroadcast)
      .set({ status: 'cancelled' })
      .where(
        'orderId = :orderId AND targetType = :type AND status = :s AND id != :id',
        {
          orderId,
          type: 'rep',
          s: 'pending',
          id: broadcast.id,
        },
      )
      .execute();

    for (const superseded of supersededReps) {
      this.assignmentGateway.emitRepRequestRemoved(superseded.targetId, orderId);
    }

    // Assign rep to order
    order.repId = repId;
    order.status = OrderStatus.REP_ASSIGNED;
    await this.orderRepository.save(order);

    // Scoring signals: accept latency (broadcast→accept) + recency
    Object.assign(rep, this.acceptSignalPatch(rep, broadcast.createdAt));
    await this.repRepository.save(rep);

    await this.statusHistoryRepository.save(
      this.statusHistoryRepository.create({
        orderId,
        fromStatus: OrderStatus.BROADCASTING_REP,
        toStatus: OrderStatus.REP_ASSIGNED,
        triggeredBy: repId,
        triggeredByRole: 'rep',
        note: 'Rep accepted assignment',
      }),
    );

    // Notify rep of confirmed assignment
    this.notificationsService.notifyAssignmentConfirmedRep({
      repId: repId,
      orderRef: order.reference,
      pickupAddress: order.pickupAddress,
      customerName: '', // will be looked up inside notifyAssignmentConfirmedRep via customer ID if needed
      orderId,
    });

    // Start vendor assignment
    await this.startVendorAssignment(orderId);

    return order;
  }

  // ─── Start vendor assignment ──────────────────────────────────────────────────

  async startVendorAssignment(orderId: string): Promise<void> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
    });
    if (!order) return;

    // Logistics legs have no washing vendor to match — the vendor (if any) is fixed
    // at creation. Once a rep accepts, the leg is ready to run: go straight to SCHEDULED.
    if (isLogisticsFlow(order.flow)) {
      const fromStatus = order.status;
      order.status = OrderStatus.SCHEDULED;
      await this.orderRepository.save(order);
      await this.statusHistoryRepository.save(
        this.statusHistoryRepository.create({
          orderId: order.id,
          fromStatus,
          toStatus: OrderStatus.SCHEDULED,
          triggeredBy: null,
          triggeredByRole: 'system',
          note: 'Logistics leg scheduled — rep assigned',
        }),
      );
      return;
    }

    // Choose-Washerman: the customer already picked the vendor — pin it directly
    // instead of broadcasting. Fall back to a normal broadcast if that vendor is no
    // longer usable (unverified / stopped serving the area) so the order isn't stuck.
    if (order.allocationMode === 'choose' && order.chosenVendorId) {
      const pinned = await this.assignChosenVendor(order, order.chosenVendorId);
      if (pinned) return;
      this.logger.warn(
        `Order ${order.reference}: chosen vendor ${order.chosenVendorId} unavailable — falling back to broadcast`,
      );
    }

    await this.ordersService.transition(
      orderId,
      OrderStatus.BROADCASTING_VENDOR,
      null,
      'system',
    );
    await this.broadcastVendors(orderId, order.areaId, 1);
  }

  /**
   * Directly assign the customer's chosen vendor (Choose-Washerman). Returns false
   * (without throwing) when the vendor can no longer take the order, so the caller
   * can fall back to a broadcast.
   */
  private async assignChosenVendor(
    order: Order,
    vendorId: string,
  ): Promise<boolean> {
    const vendor = await this.vendorRepository.findOne({
      where: { id: vendorId },
    });
    if (
      !vendor ||
      vendor.verificationStatus !== VendorVerificationStatus.VERIFIED
    )
      return false;
    if (
      !Array.isArray(vendor.areaIds) ||
      !vendor.areaIds.includes(order.areaId)
    )
      return false;

    const fromStatus = order.status;
    order.vendorId = vendorId;
    order.status = OrderStatus.VENDOR_ASSIGNED;
    await this.orderRepository.save(order);

    await this.vendorRepository.update(vendorId, {
      lastAssignedAt: new Date(),
    });

    await this.statusHistoryRepository.save(
      this.statusHistoryRepository.create({
        orderId: order.id,
        fromStatus,
        toStatus: OrderStatus.VENDOR_ASSIGNED,
        triggeredBy: vendorId,
        triggeredByRole: 'system',
        note: 'Vendor assigned — chosen by the customer',
      }),
    );

    const updatedOrder = await this.ordersService.transition(
      order.id,
      OrderStatus.SCHEDULED,
      null,
      'system',
    );
    return true;
  }

  // ─── Broadcast vendors in a batch ────────────────────────────────────────────

  async broadcastVendors(
    orderId: string,
    areaId: string,
    batchNumber: number,
  ): Promise<void> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
    });
    if (!order) return;

    const notified = await this.broadcastRepository.find({
      where: { orderId, targetType: 'vendor' },
      select: ['targetId'],
    });
    const notifiedIds = notified.map((b) => b.targetId);

    const candidates = await this.scoreVendors(areaId, notifiedIds, orderId);

    if (candidates.length === 0) {
      const area = await this.areasService.findOne(areaId);
      for (const adjacentId of area.adjacentAreaIds) {
        const adjacentCandidates = await this.scoreVendors(
          adjacentId,
          notifiedIds,
          orderId,
        );
        if (adjacentCandidates.length > 0) {
          await this.broadcastVendors(orderId, adjacentId, batchNumber);
          return;
        }
      }
      // All areas exhausted — escalate to admin (mirror the rep path).
      this.logger.warn(
        `Order ${orderId}: No available vendors found in any area — escalating`,
      );
      await this.statusHistoryRepository.save(
        this.statusHistoryRepository.create({
          orderId,
          fromStatus: order.status,
          toStatus: order.status,
          triggeredBy: null,
          triggeredByRole: 'system',
          note: 'No available vendors found in any area — requires manual admin assignment',
        }),
      );
      this.notificationsService.notifyNoVendorsAvailableAdmin({
        orderRef: order.reference,
        areaName: areaId,
        orderId,
      });
      return;
    }

    const batch = candidates.slice(0, this.broadcastN);
    const expiresAt = new Date(Date.now() + this.windowSeconds * 1000);

    for (const candidate of batch) {
      const record = this.broadcastRepository.create({
        orderId,
        targetType: 'vendor',
        targetId: candidate.id,
        batchNumber,
        priorityScore: candidate.score,
        status: 'pending',
        expiresAt,
      });
      await this.broadcastRepository.save(record);
    }

    this.logger.log(
      `Order ${orderId}: Broadcasting to ${batch.length} vendors (batch ${batchNumber})`,
    );

    // Notify each vendor
    const scheduledPickupAt = order.scheduledPickupAt
      ? new Date(order.scheduledPickupAt).toLocaleString('en-NG', {
          dateStyle: 'medium',
          timeStyle: 'short',
        })
      : '';
    for (const candidate of batch) {
      this.notificationsService.notifyAssignmentBroadcastVendor({
        vendorId: candidate.id,
        orderRef: order.reference,
        scheduledPickupAt,
        orderId,
      });
    }
  }

  // ─── Vendor accepts assignment ────────────────────────────────────────────────

  async vendorAccepts(
    orderId: string,
    vendorUserId: string,
  ): Promise<{
    order: Order;
    firstLegCode: string | null;
  } | null> {
    // Callers authenticate as the USER — resolve their vendor profile first.
    const vendor = await this.vendorRepository.findOne({
      where: { userId: vendorUserId },
    });
    if (!vendor) return null;
    const vendorId = vendor.id;
    const broadcast = await this.broadcastRepository.findOne({
      where: {
        orderId,
        targetId: vendorId,
        targetType: 'vendor',
        status: 'pending',
      },
    });
    if (!broadcast) return null;
    if (broadcast.expiresAt && broadcast.expiresAt < new Date()) return null;

    const order = await this.orderRepository.findOne({
      where: { id: orderId },
    });
    if (!order || order.status !== OrderStatus.BROADCASTING_VENDOR) return null;

    broadcast.status = 'accepted';
    broadcast.respondedAt = new Date();
    await this.broadcastRepository.save(broadcast);

    await this.broadcastRepository
      .createQueryBuilder()
      .update(AssignmentBroadcast)
      .set({ status: 'cancelled' })
      .where(
        'orderId = :orderId AND targetType = :type AND status = :s AND id != :id',
        {
          orderId,
          type: 'vendor',
          s: 'pending',
          id: broadcast.id,
        },
      )
      .execute();

    order.vendorId = vendorId;
    order.status = OrderStatus.VENDOR_ASSIGNED;
    await this.orderRepository.save(order);

    // Scoring signals: accept latency (broadcast→accept) + recency
    Object.assign(vendor, this.acceptSignalPatch(vendor, broadcast.createdAt));
    await this.vendorRepository.save(vendor);

    await this.statusHistoryRepository.save(
      this.statusHistoryRepository.create({
        orderId,
        fromStatus: OrderStatus.BROADCASTING_VENDOR,
        toStatus: OrderStatus.VENDOR_ASSIGNED,
        triggeredBy: vendorId,
        triggeredByRole: 'vendor',
        note: 'Vendor accepted assignment',
      }),
    );

    // Advance to scheduled
    await this.ordersService.transition(
      orderId,
      OrderStatus.SCHEDULED,
      null,
      'system',
    );

    const updatedOrder = await this.orderRepository.findOne({
      where: { id: orderId },
    });

    return {
      order: updatedOrder!,
      firstLegCode: updatedOrder!.firstLegCode,
    };
  }

  // ─── Admin manual assignment ──────────────────────────────────────────────────

  /** Order states from which an admin may (re)assign a rep. */
  private static readonly REP_ASSIGNABLE_STATES: OrderStatus[] = [
    OrderStatus.PAID,
    OrderStatus.BROADCASTING_REP,
    OrderStatus.REP_ASSIGNED,
  ];

  /**
   * Admin aid for manual rep assignment: ranked candidate reps for an order, nearest
   * first. Unlike the broadcast pool this does NOT drop unavailable or over-loaded
   * reps — manual assignment is the escalation used precisely when the auto-broadcast
   * found nobody, so the admin needs to see every active rep in range, each annotated
   * with why the engine would skip it. Candidate pool: ACTIVE reps whose service areas
   * cover the order's area or an adjacent area. Order: eligible reps (available, under
   * load cap, in the primary area) first, then nearest-to-pickup (reps with no saved
   * location sink within their tier), with the composite assignment score as the
   * tiebreaker. adminAssignRep remains the sole authority on what is actually permitted.
   */
  async suggestRepsForOrder(
    orderId: string,
    limit = 10,
  ): Promise<RepSuggestion[]> {
    const order = await this.orderRepository.findOne({ where: { id: orderId } });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);

    const pickup: GeoPoint | null =
      order.pickupLatitude != null && order.pickupLongitude != null
        ? { lat: order.pickupLatitude, lng: order.pickupLongitude }
        : null;

    // Primary area plus its adjacents form the candidate pool, matching the
    // broadcast's own fallback reach. If the area can't be resolved, use it alone.
    const areaIds = new Set<string>([order.areaId]);
    try {
      const area = await this.areasService.findOne(order.areaId);
      for (const adj of area.adjacentAreaIds ?? []) areaIds.add(adj);
    } catch {
      // Area no longer resolvable — fall back to the order's primary area only.
    }

    const reps = await this.repRepository
      .createQueryBuilder('r')
      .leftJoinAndSelect('r.user', 'u')
      .where('r.status = :status', { status: RepStatus.ACTIVE })
      .andWhere(
        new Brackets((qb) => {
          [...areaIds].forEach((aid, i) => {
            qb.orWhere(`r.area_ids::jsonb @> :area${i}::jsonb`, {
              [`area${i}`]: JSON.stringify([aid]),
            });
          });
        }),
      )
      .getMany();

    if (reps.length === 0) return [];

    const cfg = await this.scoringConfig();
    const openLoad = await this.openOrderCounts(
      'rep_id',
      reps.map((r) => r.id),
    );

    const suggestions: RepSuggestion[] = reps.map((rep) => {
      const load = openLoad.get(rep.id) ?? 0;
      const inPrimaryArea = (rep.areaIds ?? []).includes(order.areaId);
      const underLoadCap = load < cfg.loadCap;
      const distanceKm =
        pickup && rep.latitude != null && rep.longitude != null
          ? Math.round(
              haversineKm(pickup, { lat: rep.latitude, lng: rep.longitude }) *
                100,
            ) / 100
          : null;
      return {
        repId: rep.id,
        name: rep.user?.fullName ?? null,
        phone: rep.phone ?? rep.user?.phone ?? null,
        rating: rep.rating,
        isAvailable: rep.isAvailable,
        openOrders: load,
        atLoadCap: !underLoadCap,
        inPrimaryArea,
        distanceKm,
        locationLabel: rep.locationLabel ?? null,
        score: this.computeRepScore(rep, cfg, load, pickup).score,
        eligible: rep.isAvailable && underLoadCap && inPrimaryArea,
      };
    });

    suggestions.sort((a, b) => {
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      const da = a.distanceKm ?? Number.POSITIVE_INFINITY;
      const db = b.distanceKm ?? Number.POSITIVE_INFINITY;
      if (da !== db) return da - db;
      return b.score - a.score;
    });

    return suggestions.slice(0, limit);
  }

  async adminAssignRep(orderId: string, repId: string, adminId: string) {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
    });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);

    // The path param must be a reps.id (the rep PROFILE id), not the user id.
    // Without this check a bad id reaches the orders.rep_id FK and surfaces as a raw 500.
    const rep = await this.repRepository.findOne({ where: { id: repId } });
    if (!rep) {
      throw new NotFoundException(
        `Rep ${repId} not found — pass the reps.id (rep profile id), not the user id`,
      );
    }
    if (rep.status !== RepStatus.ACTIVE) {
      throw new BadRequestException(
        `Rep ${repId} is not active (status=${rep.status})`,
      );
    }
    // Pay-on-arrival logistics: a rep is dispatched while the leg is still unpaid.
    // Record the rep but keep the leg PENDING_PAYMENT — paying on arrival funds
    // escrow and advances it to SCHEDULED (confirmPayment). It cannot be picked up
    // until then, so the money invariant (escrow funded before settlement) holds.
    if (
      isLogisticsFlow(order.flow) &&
      order.paymentTiming === 'on_arrival' &&
      order.status === OrderStatus.PENDING_PAYMENT
    ) {
      order.repId = repId;
      await this.orderRepository.save(order);
      await this.repRepository.update(repId, { lastAssignedAt: new Date() });
      await this.statusHistoryRepository.save(
        this.statusHistoryRepository.create({
          orderId,
          fromStatus: order.status,
          toStatus: order.status,
          triggeredBy: adminId,
          triggeredByRole: 'admin',
          note: 'Rep pre-assigned (pay on arrival) — awaiting payment before pickup',
        }),
      );
      this.notificationsService.notifyAssignmentConfirmedRep({
        repId,
        orderRef: order.reference,
        pickupAddress: order.pickupAddress,
        customerName: '',
        orderId,
      });
      this.notificationsService.notifyRepAssigned({
        customerId: order.customerId,
        repId,
        orderRef: order.reference,
      });
      return order;
    }

    if (!AssignmentService.REP_ASSIGNABLE_STATES.includes(order.status)) {
      throw new BadRequestException(
        `Order ${order.reference} cannot have a rep assigned from status '${order.status}'`,
      );
    }

    const fromStatus = order.status;
    order.repId = repId;
    order.status = OrderStatus.REP_ASSIGNED;
    await this.orderRepository.save(order);

    await this.repRepository.update(repId, { lastAssignedAt: new Date() });

    await this.statusHistoryRepository.save(
      this.statusHistoryRepository.create({
        orderId,
        fromStatus,
        toStatus: OrderStatus.REP_ASSIGNED,
        triggeredBy: adminId,
        triggeredByRole: 'admin',
        note: 'Manually assigned by admin',
      }),
    );

    // Admin assignment skips the broadcast, so without these the rep (and the
    // customer) would get no notification at all. Fire-and-forget like the
    // broadcast path — a notification failure must not fail the assignment.
    this.notificationsService.notifyAssignmentConfirmedRep({
      repId,
      orderRef: order.reference,
      pickupAddress: order.pickupAddress,
      customerName: '',
      orderId,
    });
    this.notificationsService.notifyRepAssigned({
      customerId: order.customerId,
      repId,
      orderRef: order.reference,
    });

    // A logistics leg has no vendor-assignment step — once a rep is on it, it is
    // ready to run. The broadcast-accept path advances it to SCHEDULED via
    // startVendorAssignment; the manual path must do the same, or the leg would be
    // stuck at REP_ASSIGNED and repPickedUp (which requires SCHEDULED) could never fire.
    if (isLogisticsFlow(order.flow)) {
      await this.startVendorAssignment(order.id);
      return (
        (await this.orderRepository.findOne({ where: { id: orderId } })) ??
        order
      );
    }

    return order;
  }

  /** Order states from which an admin may (re)assign a vendor. */
  private static readonly VENDOR_ASSIGNABLE_STATES: OrderStatus[] = [
    OrderStatus.REP_ASSIGNED,
    OrderStatus.BROADCASTING_VENDOR,
    OrderStatus.VENDOR_ASSIGNED,
  ];

  async adminAssignVendor(orderId: string, vendorId: string, adminId: string) {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
    });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);

    // The path param must be a vendors.id (vendor PROFILE id), not the user id —
    // otherwise a bad id hits the orders.vendor_id FK and surfaces as a raw 500.
    const vendor = await this.vendorRepository.findOne({
      where: { id: vendorId },
    });
    if (!vendor) {
      throw new NotFoundException(
        `Vendor ${vendorId} not found — pass the vendors.id (vendor profile id), not the user id`,
      );
    }
    if (vendor.verificationStatus !== VendorVerificationStatus.VERIFIED) {
      throw new BadRequestException(
        `Vendor ${vendorId} is not verified (status=${vendor.verificationStatus})`,
      );
    }
    if (!AssignmentService.VENDOR_ASSIGNABLE_STATES.includes(order.status)) {
      throw new BadRequestException(
        `Order ${order.reference} cannot have a vendor assigned from status '${order.status}'`,
      );
    }

    const fromStatus = order.status;
    order.vendorId = vendorId;
    order.status = OrderStatus.VENDOR_ASSIGNED;
    await this.orderRepository.save(order);

    await this.vendorRepository.update(vendorId, {
      lastAssignedAt: new Date(),
    });

    await this.statusHistoryRepository.save(
      this.statusHistoryRepository.create({
        orderId,
        fromStatus,
        toStatus: OrderStatus.VENDOR_ASSIGNED,
        triggeredBy: adminId,
        triggeredByRole: 'admin',
        note: 'Vendor manually assigned by admin',
      }),
    );

    await this.ordersService.transition(
      orderId,
      OrderStatus.SCHEDULED,
      null,
      'system',
    );

    // Admin assignment skips the vendor broadcast — notify the assigned vendor
    // directly (fire-and-forget; a notification failure must not fail the assignment).
    this.notificationsService.notifyVendorAssigned({
      vendorId,
      orderRef: order.reference,
    });

    return order;
  }

  // ─── Broadcast history ────────────────────────────────────────────────────────

  async getBroadcastHistory(orderId: string) {
    return this.broadcastRepository.find({
      where: { orderId },
      order: { createdAt: 'ASC' },
    });
  }

  // ─── Priority scoring ─────────────────────────────────────────────────────────

  private async scoreReps(
    areaId: string,
    excludeIds: string[],
    pickup: GeoPoint | null,
  ): Promise<ScoredCandidate[]> {
    // The area filter GATES eligibility; proximity (via pickup) only orders the
    // eligible reps inside computeRepScore — the hybrid allocation model.
    const qb = this.repRepository
      .createQueryBuilder('r')
      .where('r.is_available = true')
      .andWhere('r.status = :status', { status: RepStatus.ACTIVE })
      .andWhere(`r.area_ids::jsonb @> :areaId::jsonb`, {
        areaId: JSON.stringify([areaId]),
      });

    if (excludeIds.length > 0) {
      qb.andWhere('r.id NOT IN (:...excludeIds)', { excludeIds });
    }

    const reps = await qb.getMany();
    const cfg = await this.scoringConfig();
    const openLoad = await this.openOrderCounts(
      'rep_id',
      reps.map((r) => r.id),
    );

    const scored = reps
      .filter((rep) => (openLoad.get(rep.id) ?? 0) < cfg.loadCap) // hard load cap
      .map((rep) =>
        this.computeRepScore(rep, cfg, openLoad.get(rep.id) ?? 0, pickup),
      )
      .sort((a, b) => b.score - a.score);

    return this.applyFairnessSlot(scored, cfg);
  }

  private async scoreVendors(
    areaId: string,
    excludeIds: string[],
    orderId: string,
  ): Promise<ScoredCandidate[]> {
    const qb = this.vendorRepository
      .createQueryBuilder('v')
      .where('v.is_available = true')
      .andWhere('v.verification_status = :vs', {
        vs: VendorVerificationStatus.VERIFIED,
      })
      .andWhere(`v.area_ids::jsonb @> :areaId::jsonb`, {
        areaId: JSON.stringify([areaId]),
      });

    if (excludeIds.length > 0) {
      qb.andWhere('v.id NOT IN (:...excludeIds)', { excludeIds });
    }

    const vendors = await qb.getMany();
    const cfg = await this.scoringConfig();
    const openLoad = await this.openOrderCounts(
      'vendor_id',
      vendors.map((v) => v.id),
    );

    const scored = vendors
      .filter((v) => (openLoad.get(v.id) ?? 0) < cfg.loadCap) // hard load cap
      .map((v) => this.computeVendorScore(v, cfg, openLoad.get(v.id) ?? 0))
      .sort((a, b) => b.score - a.score);

    return this.applyFairnessSlot(scored, cfg);
  }

  /**
   * Rep priority score formula:
   *  base = rating × 20 (0–100 points)
   *  admin priority bonus: lower number = higher bonus (max +50)
   *  Result: higher is better
   */
  // ─── Composite scoring: score = 100·(wP·P + wL·L + wF·F) ────────────────────────
  // All sub-signals normalize to [0,1]; unknown signals score a neutral 0.5 so new
  // providers aren't punished for missing history. Weights/constants live in
  // platform_config.assignment_scoring (admin-tunable, no deploy needed).

  private async scoringConfig(): Promise<AssignmentScoringConfig> {
    const config = await this.platformConfigService.getConfig();
    return {
      ...DEFAULT_ASSIGNMENT_SCORING,
      ...(config.assignmentScoring ?? {}),
    };
  }

  /** Open (non-terminal) order count per candidate, one grouped query. */
  private async openOrderCounts(
    column: 'rep_id' | 'vendor_id',
    ids: string[],
  ): Promise<Map<string, number>> {
    if (!ids.length) return new Map();
    const rows = await this.orderRepository
      .createQueryBuilder('o')
      .select(`o.${column}`, 'pid')
      .addSelect('COUNT(*)', 'n')
      .where(`o.${column} IN (:...ids)`, { ids })
      .andWhere('o.status NOT IN (:...terminal)', {
        terminal: OPEN_LOAD_TERMINAL,
      })
      .groupBy(`o.${column}`)
      .getRawMany<{ pid: string; n: string }>();
    return new Map(rows.map((r) => [r.pid, Number(r.n)]));
  }

  /** Fairness bucket, shared shape for reps and vendors. */
  private fairnessScore(
    cfg: AssignmentScoringConfig,
    lastAssignedAt: Date | null,
    createdAt: Date,
    openOrders: number,
    completedJobs: number,
  ): number {
    const sinceMs =
      Date.now() - new Date(lastAssignedAt ?? createdAt).getTime();
    const recency = clamp01(sinceMs / (cfg.recencyCapH * 3600_000));
    const loadRoom = clamp01(1 - openOrders / cfg.loadCap);
    const newbie = completedJobs < cfg.newbieN ? 1 : 0;
    return 0.5 * recency + 0.3 * loadRoom + 0.2 * newbie;
  }

  /** Reserve one of the top-N slots for the most-starved (highest fairness) candidate. */
  private applyFairnessSlot(
    sorted: ScoredCandidate[],
    cfg: AssignmentScoringConfig,
  ): ScoredCandidate[] {
    if (!cfg.fairnessSlot || sorted.length <= this.broadcastN) return sorted;
    const topN = sorted.slice(0, this.broadcastN);
    const maxFair = sorted.reduce(
      (best, c) => (c.fairness > best.fairness ? c : best),
      sorted[0],
    );
    if (topN.some((c) => c.id === maxFair.id)) return sorted;
    // Swap the most-starved candidate into the last slot of the first batch.
    const rest = sorted.filter((c) => c.id !== maxFair.id);
    return [
      ...rest.slice(0, this.broadcastN - 1),
      maxFair,
      ...rest.slice(this.broadcastN - 1),
    ];
  }

  private computeRepScore(
    rep: Rep,
    cfg: AssignmentScoringConfig,
    openOrders: number,
    pickup: GeoPoint | null,
  ): ScoredCandidate {
    const windowSec = this.windowSeconds;

    // Performance
    const rating01 = clamp01((rep.rating ?? 0) / 5);
    const onTime01 =
      rep.totalDeliveries > 0
        ? clamp01(rep.onTimeDeliveries / rep.totalDeliveries)
        : 0.5;
    const latency01 =
      rep.avgAcceptLatencySec != null
        ? clamp01(1 - rep.avgAcceptLatencySec / windowSec)
        : 0.5;
    const complete01 =
      rep.acceptCount > 0
        ? clamp01(rep.totalDeliveries / rep.acceptCount)
        : 0.5;
    const P =
      0.4 * rating01 + 0.25 * onTime01 + 0.2 * latency01 + 0.15 * complete01;

    // Loyalty (loyalty-points ledger lands here later as a third term)
    const profile01 = (rep.phone ? 0.5 : 0) + (rep.contractUrl ? 0.5 : 0);
    const tenure01 = clamp01(
      Math.log(1 + rep.totalDeliveries) / Math.log(1 + cfg.satOrders),
    );
    const L = 0.5 * profile01 + 0.5 * tenure01;

    // Fairness
    const F = this.fairnessScore(
      cfg,
      rep.lastAssignedAt,
      rep.createdAt,
      openOrders,
      rep.totalDeliveries,
    );

    // Proximity: closer to the pickup is better. Neutral (0.5) when either the
    // rep has no saved operating location or the order has no pickup coords, so
    // the optional location feature never starves an otherwise-eligible rep.
    const D = proximityScore(pickup, rep, cfg.proxCapKm);

    // Admin nudge retained: assignmentPriority (lower = preferred) adds up to +5 points.
    const priorityBonus =
      Math.max(0, 100 - (rep.assignmentPriority ?? 100)) / 20;

    return {
      id: rep.id,
      score:
        Math.round(
          (100 *
            (cfg.wPerf * P + cfg.wLoyalty * L + cfg.wFair * F + cfg.wProx * D) +
            priorityBonus) *
            100,
        ) / 100,
      fairness: F,
    };
  }

  /**
   * Vendor priority score formula:
   *  base = rating × 20 (0–100 points)
   */
  private computeVendorScore(
    vendor: Vendor,
    cfg: AssignmentScoringConfig,
    openOrders: number,
  ): ScoredCandidate {
    const windowSec = this.windowSeconds;

    // Performance (vendors have no delivery counters — rating leads, latency assists)
    const rating01 = clamp01((vendor.rating ?? 0) / 5);
    const latency01 =
      vendor.avgAcceptLatencySec != null
        ? clamp01(1 - vendor.avgAcceptLatencySec / windowSec)
        : 0.5;
    const P = 0.7 * rating01 + 0.3 * latency01;

    // Loyalty
    const profile01 =
      (vendor.businessName ? 0.4 : 0) +
      (vendor.logoUrl ? 0.3 : 0) +
      (vendor.phone ? 0.3 : 0);
    const tenure01 = clamp01(
      Math.log(1 + vendor.acceptCount) / Math.log(1 + cfg.satOrders),
    );
    const L = 0.5 * profile01 + 0.5 * tenure01;

    // Fairness
    const F = this.fairnessScore(
      cfg,
      vendor.lastAssignedAt,
      vendor.createdAt,
      openOrders,
      vendor.acceptCount,
    );

    // Vendors do not use the proximity term (garments travel to them, not them
    // to the pickup). Renormalize over the three non-proximity weights so the
    // vendor score stays on a 0-100 scale and is independent of wProx.
    const wSum = cfg.wPerf + cfg.wLoyalty + cfg.wFair || 1;

    return {
      id: vendor.id,
      score:
        Math.round(
          ((100 * (cfg.wPerf * P + cfg.wLoyalty * L + cfg.wFair * F)) / wSum) *
            100,
        ) / 100,
      fairness: F,
    };
  }

  /** Incremental rolling mean + recency counters, recorded when a provider accepts. */
  private acceptSignalPatch(
    current: { avgAcceptLatencySec: number | null; acceptCount: number },
    broadcastCreatedAt: Date,
  ) {
    const latencySec = Math.max(
      0,
      (Date.now() - new Date(broadcastCreatedAt).getTime()) / 1000,
    );
    const n = current.acceptCount ?? 0;
    const newAvg =
      current.avgAcceptLatencySec == null
        ? latencySec
        : current.avgAcceptLatencySec +
          (latencySec - current.avgAcceptLatencySec) / (n + 1);
    return {
      avgAcceptLatencySec: Math.round(newAvg * 100) / 100,
      acceptCount: n + 1,
      lastAssignedAt: new Date(),
    };
  }
}
