import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { makeTrackingCode, isTrackingCodeShaped } from './tracking-code.util';
import { Order, OrderFlow, OrderPaymentTiming, LogisticsRecipient, LogisticsCounterparty, isLogisticsFlow } from '../../database/entities/order.entity';
import { OrderStatusHistory } from '../../database/entities/order-status-history.entity';
import { Vendor } from '../../database/entities/vendor.entity';
import { User } from '../../database/entities/user.entity';
import { OrderStatus } from '../../common/enums/order-status.enum';
import { VendorVerificationStatus } from '../../common/enums/vendor-verification-status.enum';
import { TransportService } from '../transport/transport.service';
import { PlatformConfigService } from '../platform-config/platform-config.service';
import { PricingService } from '../pricing/pricing.service';
import { AreasService } from '../areas/areas.service';
import { OrdersService } from '../orders/orders.service';
import { OrderFundingService } from '../orders/order-funding.service';
import { WalletsService } from '../wallets/wallets.service';
import { NotificationsService } from '../notifications/notifications.service';

interface Coord { latitude: number; longitude: number }

export interface CreateLogisticsInput {
  vendorId: string;                 // the platform vendor (counterparty) — required in all flows
  recipient?: LogisticsRecipient;   // ad-hoc counterparty (vendor-initiated flows)
  scheduledPickupAt?: string;
  note?: string;
  roundTrip?: boolean;              // vendor-initiated: this collect leg is half of a round trip
  paymentTiming?: OrderPaymentTiming; // 'on_creation' (default) or 'on_arrival'
}

@Injectable()
export class LogisticsService {
  private readonly logger = new Logger(LogisticsService.name);

  constructor(
    @InjectRepository(Order) private orderRepo: Repository<Order>,
    @InjectRepository(Vendor) private vendorRepo: Repository<Vendor>,
    @InjectRepository(User) private userRepo: Repository<User>,
    private transportService: TransportService,
    private platformConfigService: PlatformConfigService,
    private pricingService: PricingService,
    private areasService: AreasService,
    private ordersService: OrdersService,
    private orderFundingService: OrderFundingService,
    private walletsService: WalletsService,
    private notificationsService: NotificationsService,
    private dataSource: DataSource,
  ) {}

  // ─── Public creators ─────────────────────────────────────────────────────────

  /** Vendor-initiated: rep delivers the vendor's clean clothes to a recipient. */
  async createDelivery(requesterUserId: string, input: CreateLogisticsInput) {
    const vendor = await this.requireLocatedVendorOwnedBy(input.vendorId, requesterUserId);
    const recipient = this.requireRecipient(input.recipient);
    return this.createLeg({
      flow: 'logistics_delivery',
      requesterType: 'vendor',
      ownerUserId: requesterUserId,
      vendor,
      from: { latitude: vendor.latitude!, longitude: vendor.longitude! },
      fromAddress: vendor.businessName ?? 'Vendor shop',
      to: { latitude: recipient.latitude, longitude: recipient.longitude },
      recipient,
      scheduledPickupAt: input.scheduledPickupAt,
      note: input.note,
      paymentTiming: input.paymentTiming,
    });
  }

  /** Vendor-initiated: rep collects a recipient's clothes and brings them to the vendor. */
  async createCollect(requesterUserId: string, input: CreateLogisticsInput) {
    const vendor = await this.requireLocatedVendorOwnedBy(input.vendorId, requesterUserId);
    const recipient = this.requireRecipient(input.recipient);
    return this.createLeg({
      flow: 'logistics_collect',
      requesterType: 'vendor',
      ownerUserId: requesterUserId,
      vendor,
      from: { latitude: recipient.latitude, longitude: recipient.longitude },
      fromAddress: recipient.address,
      to: { latitude: vendor.latitude!, longitude: vendor.longitude! },
      recipient,
      scheduledPickupAt: input.scheduledPickupAt,
      note: input.note,
      roundTrip: input.roundTrip,
      paymentTiming: input.paymentTiming,
    });
  }

  /**
   * Customer-initiated: the customer already handed clothes to a platform vendor
   * off-app and wants a rep to bring them back (vendor → customer).
   */
  async createCustomerCollect(
    customerUserId: string,
    input: { vendorId: string; customerAddress: string; latitude: number; longitude: number; scheduledPickupAt?: string; note?: string },
  ) {
    const vendor = await this.requireLocatedVendor(input.vendorId);
    if (!(input.latitude != null && input.longitude != null)) {
      throw new BadRequestException('Your delivery coordinates are required');
    }
    return this.createLeg({
      flow: 'logistics_delivery',
      requesterType: 'customer',
      ownerUserId: customerUserId,
      vendor,
      from: { latitude: vendor.latitude!, longitude: vendor.longitude! },
      fromAddress: vendor.businessName ?? 'Vendor shop',
      to: { latitude: input.latitude, longitude: input.longitude },
      recipient: null,
      customerAddress: input.customerAddress,
      scheduledPickupAt: input.scheduledPickupAt,
      note: input.note,
    });
  }

  /** Vendor-initiated round trip: creates the collect leg now; the delivery leg is
   *  created later via markReadyToDeliver once the vendor has washed off-app. */
  async createRoundTrip(requesterUserId: string, input: CreateLogisticsInput) {
    return this.createCollect(requesterUserId, { ...input, roundTrip: true });
  }

  /**
   * Customer-initiated full booking (the mobile logistics flow). One entry point for
   * all three services against either a platform vendor (by id, must be verified) or
   * an off-platform vendor the customer types in (no Vendor record — stored as the
   * leg's counterparty so the rep/ops can reach the shop):
   *   - collect     → vendor → customer (logistics_delivery): get ready clothes back.
   *   - send        → customer → vendor (logistics_collect): drop clothes at the shop.
   *   - round_trip  → customer → vendor now; the return (vendor → customer) spawns on
   *                   markReadyToDeliver (confirmed by the vendor, the customer, or admin).
   * The customer is the owner/payer; pricing is server-computed from the two points.
   */
  async createCustomerBooking(
    customerUserId: string,
    input: {
      service: 'collect' | 'send' | 'round_trip';
      onPlatform: boolean;
      vendorId?: string;
      vendor?: { name: string; phone: string; address: string; latitude: number; longitude: number };
      customer: { address: string; latitude: number; longitude: number };
      scheduledPickupAt?: string;
      note?: string;
    },
  ) {
    const c = input.customer;
    if (!(c && c.latitude != null && c.longitude != null && c.address?.trim())) {
      throw new BadRequestException('Your address and coordinates are required');
    }

    // Resolve the vendor end: a verified platform vendor, or a typed off-platform shop.
    let vendorRecord: Vendor | null = null;
    let vendorCoord: Coord;
    let vendorAddress: string;
    let counterparty: LogisticsCounterparty | null = null;

    if (input.onPlatform) {
      if (!input.vendorId) throw new BadRequestException('Select a vendor');
      vendorRecord = await this.requireLocatedVendor(input.vendorId);
      vendorCoord = { latitude: vendorRecord.latitude!, longitude: vendorRecord.longitude! };
      vendorAddress = vendorRecord.businessName ?? 'Vendor shop';
    } else {
      const v = input.vendor;
      if (!v || !v.name?.trim() || !v.phone?.trim() || !v.address?.trim() || v.latitude == null || v.longitude == null) {
        throw new BadRequestException("The vendor's name, phone, address and location are required");
      }
      vendorCoord = { latitude: v.latitude, longitude: v.longitude };
      vendorAddress = v.address.trim();
      counterparty = {
        name: v.name.trim(),
        phone: v.phone.trim(),
        address: v.address.trim(),
        latitude: v.latitude,
        longitude: v.longitude,
      };
    }

    const customerCoord: Coord = { latitude: c.latitude, longitude: c.longitude };
    const customerAddress = c.address.trim();
    const isCollect = input.service === 'collect';

    return this.createLeg({
      // collect: vendor → customer; send / round_trip: customer → vendor.
      flow: isCollect ? 'logistics_delivery' : 'logistics_collect',
      requesterType: 'customer',
      ownerUserId: customerUserId,
      vendor: vendorRecord,
      from: isCollect ? vendorCoord : customerCoord,
      fromAddress: isCollect ? vendorAddress : customerAddress,
      to: isCollect ? customerCoord : vendorCoord,
      toAddress: isCollect ? customerAddress : vendorAddress,
      recipient: null,
      counterparty,
      customerAddress,
      scheduledPickupAt: input.scheduledPickupAt,
      note: input.note,
      roundTrip: input.service === 'round_trip',
    });
  }

  /**
   * Account-less guest operator (a laundry operator with no vendor account):
   * both endpoints are supplied explicitly — their shop (typed in, since there
   * is no saved Vendor record) and the customer (`recipient`). The guest's own
   * user is the owner/payer, the leg carries `vendor_id = null` and
   * `requester_type = 'guest'`, and it is always pay-on-creation (a rep is never
   * dispatched for a guest before payment). Geometry mirrors the vendor flows:
   * delivery = shop → customer, collect = customer → shop.
   */
  async createGuestLeg(
    ownerUserId: string,
    input: {
      flow: 'logistics_delivery' | 'logistics_collect';
      shopAddress: string;
      shopLatitude: number;
      shopLongitude: number;
      recipient: LogisticsRecipient;
      scheduledPickupAt?: string;
      note?: string;
    },
  ) {
    const recipient = this.requireRecipient(input.recipient);
    const shop: Coord = { latitude: input.shopLatitude, longitude: input.shopLongitude };
    const customer: Coord = { latitude: recipient.latitude, longitude: recipient.longitude };
    const isDelivery = input.flow === 'logistics_delivery';

    // The guest operator IS the shop. Their name and phone are captured at /guest/verify
    // and live on the owner user; persist them (with the typed shop address/coords) as the
    // leg's counterparty so the ops console and the rider brief can reach the shop, instead
    // of falling back to a nameless "Operator shop" with no phone.
    const owner = await this.userRepo.findOne({ where: { id: ownerUserId } });
    const ownerName = owner?.fullName?.trim();
    const counterparty: LogisticsCounterparty = {
      name: ownerName && ownerName.toLowerCase() !== 'guest' ? ownerName : 'Operator shop',
      phone: owner?.phone ?? '',
      address: input.shopAddress,
      latitude: input.shopLatitude,
      longitude: input.shopLongitude,
    };

    return this.createLeg({
      flow: input.flow,
      requesterType: 'guest',
      ownerUserId,
      vendor: null,
      from: isDelivery ? shop : customer,
      fromAddress: isDelivery ? input.shopAddress : recipient.address,
      to: isDelivery ? customer : shop,
      recipient,
      counterparty,
      scheduledPickupAt: input.scheduledPickupAt,
      note: input.note,
      paymentTiming: 'on_creation',
    });
  }

  /**
   * Round-trip: once the vendor has finished washing (off-app) they mark the collect
   * leg ready; this spawns the delivery leg (vendor → the same recipient) as a draft
   * to be paid and run.
   */
  async markReadyToDeliver(
    collectOrderId: string,
    requesterUserId: string,
    opts?: { asAdmin?: boolean },
  ) {
    const collect = await this.ordersService.findOne(collectOrderId);
    // Owner = the leg's customer/payer (a vendor on their own leg, or a customer on a
    // customer-initiated round trip). An admin may trigger it on anyone's behalf.
    if (!opts?.asAdmin && collect.customerId !== requesterUserId) {
      throw new ForbiddenException('Access denied');
    }
    if (collect.flow !== 'logistics_collect') throw new BadRequestException('Not a collect leg');
    if (!(collect.pricingSnapshot as any)?.roundTrip) throw new BadRequestException('This leg is not part of a round trip');

    const existing = await this.orderRepo.findOne({ where: { parentOrderId: collect.id } });
    if (existing) return this.present(existing);

    // Origin of the return (delivery) leg = the shop: a platform vendor record, or the
    // off-platform counterparty typed in at booking.
    const counterparty = collect.logisticsCounterparty;
    let vendor: Vendor | null = null;
    let fromCoord: Coord;
    let fromAddress: string;
    if (collect.vendorId) {
      vendor = await this.loadVendorWithLocation(collect.vendorId, false);
      fromCoord = { latitude: vendor.latitude!, longitude: vendor.longitude! };
      fromAddress = vendor.businessName ?? 'Vendor shop';
    } else if (counterparty && counterparty.latitude != null && counterparty.longitude != null) {
      fromCoord = { latitude: counterparty.latitude, longitude: counterparty.longitude };
      fromAddress = counterparty.address;
    } else {
      throw new BadRequestException('Collect leg has no shop (vendor or counterparty) on record');
    }

    // Destination = the customer end. A vendor/guest round trip carries it as `recipient`;
    // a customer-initiated round trip returns to the customer's own pickup point.
    const toCoord: Coord = collect.recipient
      ? { latitude: collect.recipient.latitude, longitude: collect.recipient.longitude }
      : { latitude: collect.pickupLatitude!, longitude: collect.pickupLongitude! };
    const toAddress = collect.recipient?.address ?? collect.pickupAddress;

    await this.orderRepo.update(collect.id, { readyToDeliverAt: new Date() });

    return this.createLeg({
      flow: 'logistics_delivery',
      requesterType: collect.requesterType,
      ownerUserId: collect.customerId, // the original owner/payer, even when an admin triggers
      vendor,
      from: fromCoord,
      fromAddress,
      to: toCoord,
      toAddress,
      recipient: collect.recipient,
      counterparty,
      parentOrderId: collect.id,
    });
  }

  // ─── Payment (reuses existing rails) ─────────────────────────────────────────

  /** Customer pays from their WashPoints wallet (customer-initiated flow). */
  async payFromWallet(orderId: string, customerUserId: string) {
    return this.ordersService.confirmPayment(orderId, customerUserId);
  }

  /** Create a card payment link for a logistics leg (vendor pays, or a recipient link). */
  async createPaymentLink(orderId: string, requesterUserId: string, purpose: 'self' | 'sponsor') {
    return this.orderFundingService.createLink(orderId, requesterUserId, { purpose });
  }

  // ─── Rep leg lifecycle (API-driven; mobile/admin) ────────────────────────────

  async repPickedUp(orderId: string, repUserId: string) {
    const order = await this.loadLeg(orderId);
    await this.assertRep(order, repUserId);
    if (order.status !== OrderStatus.SCHEDULED) {
      throw new BadRequestException('Leg must be scheduled before pickup');
    }
    return this.setStatus(order, OrderStatus.PICKED_UP, repUserId, 'Picked up at origin');
  }

  async repDelivered(orderId: string, repUserId: string) {
    const order = await this.loadLeg(orderId);
    await this.assertRep(order, repUserId);
    if (order.status !== OrderStatus.PICKED_UP) {
      throw new BadRequestException('Leg must be picked up before delivery');
    }
    await this.setStatus(order, OrderStatus.DELIVERED, repUserId, 'Delivered at destination');
    // Settlement (rep transport + platform mobility fee) runs via the logistics branch.
    return this.ordersService.completeOrder(order.id, repUserId, 'admin');
  }

  // ─── Admin leg lifecycle (ops console) ───────────────────────────────────────
  // Mirror the rep leg actions for operators coordinating riders off-app. These stay
  // on the same guarded path (scheduled → picked_up → delivered → completed) so the
  // escrow/settlement invariants hold; they never skip or reverse steps. Each change
  // is attributed to the acting admin in the status history for audit.

  /** Admin: mark a scheduled leg picked up at origin. */
  async adminMarkPickedUp(orderId: string, adminUserId: string) {
    const order = await this.loadLeg(orderId);
    if (order.status !== OrderStatus.SCHEDULED) {
      throw new BadRequestException('Leg must be scheduled before pickup');
    }
    return this.setStatus(order, OrderStatus.PICKED_UP, adminUserId, 'Picked up at origin (admin)', 'admin');
  }

  /** Admin: mark a picked-up leg delivered — settles the leg (releases escrow, pays the rep + platform). */
  async adminMarkDelivered(orderId: string, adminUserId: string) {
    const order = await this.loadLeg(orderId);
    if (order.status !== OrderStatus.PICKED_UP) {
      throw new BadRequestException('Leg must be picked up before delivery');
    }
    await this.setStatus(order, OrderStatus.DELIVERED, adminUserId, 'Delivered at destination (admin)', 'admin');
    // Settlement (rep transport + platform mobility fee) runs via the logistics branch.
    return this.ordersService.completeOrder(order.id, adminUserId, 'admin');
  }

  /**
   * Admin: cancel a logistics leg before pickup. Refunds the payer and releases escrow
   * when the leg was already paid (handled by the orders service); refuses once the leg
   * has been picked up (enforced by the shared cancellable-state guard).
   */
  async adminCancel(orderId: string, adminUserId: string, reason: string) {
    await this.loadLeg(orderId); // 404 unless this is a logistics leg
    return this.ordersService.adminCancelOrder(orderId, adminUserId, reason?.trim() || 'Cancelled by admin');
  }

  // ─── Public tracking (recipient) ─────────────────────────────────────────────

  async trackByToken(token: string) {
    const raw = (token ?? '').trim();
    // New codes are short + uppercase (unambiguous charset), so let users type
    // them in any case. Legacy long base64url tokens stay case-sensitive.
    let order = await this.orderRepo.findOne({ where: { trackingToken: raw } });
    if (!order && isTrackingCodeShaped(raw) && raw !== raw.toUpperCase()) {
      order = await this.orderRepo.findOne({ where: { trackingToken: raw.toUpperCase() } });
    }
    if (!order || !isLogisticsFlow(order.flow)) throw new NotFoundException('Tracking link not found');
    return {
      reference: order.reference,
      flow: order.flow,
      status: order.status,
      // First name only — this endpoint is public and the code is short/typeable,
      // so the payload stays low-sensitivity (no full name, phone or address).
      recipientFirstName: order.recipient?.name?.trim().split(/\s+/)[0] ?? null,
      scheduledPickupAt: order.scheduledPickupAt,
    };
  }

  /**
   * Rich tracking for the leg's owner (the customer who booked it): the live
   * status, the full status-change history with timestamps, the assigned rider's
   * name once there is one, the flow, and the scheduled pickup time. Unlike the
   * public token endpoint this requires auth and verifies ownership, so it can
   * safely return the rider and the timeline. Admins use the admin views.
   */
  async trackDetails(token: string, userId: string) {
    const raw = (token ?? '').trim();
    const relations = ['rep', 'rep.user'];
    let order = await this.orderRepo.findOne({
      where: { trackingToken: raw },
      relations,
    });
    if (!order && isTrackingCodeShaped(raw) && raw !== raw.toUpperCase()) {
      order = await this.orderRepo.findOne({
        where: { trackingToken: raw.toUpperCase() },
        relations,
      });
    }
    if (!order || !isLogisticsFlow(order.flow)) {
      throw new NotFoundException('Tracking link not found');
    }
    if (order.customerId !== userId) {
      throw new ForbiddenException('You can only track your own orders');
    }

    const history = await this.orderRepo.manager.find(OrderStatusHistory, {
      where: { orderId: order.id },
      order: { createdAt: 'ASC' },
    });
    // One entry per status (the first time it was entered), in chronological order.
    const seen = new Set<string>();
    const stages = history
      .filter((h) => !seen.has(h.toStatus) && !!seen.add(h.toStatus))
      .map((h) => ({ status: h.toStatus, at: h.createdAt }));

    const repName = order.rep?.user?.fullName?.trim() || null;

    return {
      reference: order.reference,
      flow: order.flow,
      status: order.status,
      scheduledPickupAt: order.scheduledPickupAt,
      rep: repName ? { fullName: repName } : null,
      stages,
    };
  }

  // ─── Internals ────────────────────────────────────────────────────────────────

  private async createLeg(p: {
    flow: OrderFlow;
    requesterType: 'customer' | 'vendor' | 'guest';
    ownerUserId: string;
    vendor: Vendor | null; // null for guest (account-less operator) legs
    from: Coord;
    fromAddress: string;
    to: Coord;
    toAddress?: string; // destination label when neither recipient nor customerAddress fits
    recipient: LogisticsRecipient | null;
    counterparty?: LogisticsCounterparty | null; // off-platform vendor shop (customer-initiated)
    customerAddress?: string;
    scheduledPickupAt?: string;
    note?: string;
    roundTrip?: boolean;
    parentOrderId?: string;
    paymentTiming?: OrderPaymentTiming;
  }) {
    // Area is derived from the pickup (A) point so the rep broadcast targets the right area.
    const resolution = await this.areasService.resolveAreaForPoint(p.from.latitude, p.from.longitude, {
      source: 'order_placed',
    });
    const areaId = resolution?.area.id;
    if (!areaId) throw new BadRequestException('Could not determine a service area for the pickup point');

    // The requester (vendor user or customer) is the order owner and payer; ensure
    // their WashPoints wallet exists so both the wallet and card payment paths work.
    await this.walletsService.getOrCreateWallet(p.ownerUserId);

    const [rate, cfg, leg] = await Promise.all([
      this.pricingService.getActiveConversionRate(),
      this.platformConfigService.getConfig(),
      this.transportService.legFee(
        { lat: p.from.latitude, lng: p.from.longitude },
        { lat: p.to.latitude, lng: p.to.longitude },
      ),
    ]);

    const transportWp = leg.transportWp;
    // Mobility fee is authored in ₦ (flat + % of the leg transport ₦), then converted
    // to WP for the ledger at the same rate the leg is priced on.
    const mobilityFeeNgn =
      Number(cfg.logisticsMobilityFeeNgn ?? 0) +
      (leg.transportNgn * Number(cfg.logisticsMobilityFeePercent ?? 0)) / 100;
    const mobilityFeeWp =
      rate.pointsPerUnit > 0 ? Math.round(mobilityFeeNgn * rate.pointsPerUnit) : 0;
    const totalWP = transportWp + mobilityFeeWp;
    const nairaEquivalent = rate.pointsPerUnit > 0 ? Math.round(totalWP / rate.pointsPerUnit) : 0;

    const pricing = {
      logistics: true,
      flow: p.flow,
      transportWp,
      mobilityFeeWp,
      distanceKm: leg.distanceKm,
      roundTrip: !!p.roundTrip,
      from: p.fromAddress,
      to: p.toAddress ?? p.recipient?.address ?? p.customerAddress ?? 'Destination',
      offPlatformVendor: !!p.counterparty,
    };

    const ref = this.generateReference();
    const trackingToken = await this.generateTrackingToken();
    const order = await this.dataSource.transaction(async (manager) => {
      const o = manager.create(Order, {
        reference:                ref,
        customerId:               p.ownerUserId,
        companyId:                null,
        repId:                    null,
        vendorId:                 p.vendor?.id ?? null,
        requesterType:            p.requesterType,
        paymentTiming:            p.paymentTiming ?? 'on_creation',
        allocationMode:           'automatic',
        chosenVendorId:           null,
        areaId,
        areaLocationId:           resolution?.covered ? resolution.location.id : null,
        coverageMatched:          !!resolution?.covered,
        flow:                     p.flow,
        bagId:                    null,
        itemSelections:           null,
        bundleId:                 null,
        serviceType:              'wash_fold', // filler — logistics has no washing service
        bagSize:                  null,
        specialItems:             [],
        ironingCount:             0,
        pickupAddress:            p.fromAddress,
        pickupLatitude:           p.from.latitude,
        pickupLongitude:          p.from.longitude,
        dropoffLatitude:          p.to.latitude,
        dropoffLongitude:         p.to.longitude,
        recipient:                p.recipient,
        logisticsCounterparty:    p.counterparty ?? null,
        scheduledPickupAt:        p.scheduledPickupAt ? new Date(p.scheduledPickupAt) : new Date(),
        deliveryDeadline:         null,
        specialInstructions:      p.note ?? null,
        pricingSnapshot:          pricing as any,
        totalWP,
        nairaEquivalentSnapshot:  nairaEquivalent,
        conversionRateSnapshot:   rate.pointsPerUnit,
        conversionRateId:         rate.id,
        vendorShareWP:            null,
        vendorShareNairaSnapshot: null,
        repShareWP:               null,
        platformShareWP:          null,
        transportEstimateWp:      transportWp,
        mobilityFeeWp,
        parentOrderId:            p.parentOrderId ?? null,
        trackingToken,
        garmentLog:               null,
        status:                   OrderStatus.PENDING_PAYMENT,
        autoCompleteAt:           null,
      });
      await manager.save(o);
      await manager.save(manager.create(OrderStatusHistory, {
        orderId:         o.id,
        fromStatus:      null,
        toStatus:        OrderStatus.PENDING_PAYMENT,
        triggeredBy:     p.ownerUserId,
        triggeredByRole: p.requesterType === 'vendor' ? 'vendor' : 'customer',
        note:            'Logistics leg created — awaiting payment',
      }));
      return o;
    });

    this.logger.log(`Logistics leg created: ${ref} (${p.flow}) ₦${nairaEquivalent} / ${totalWP} WP`);

    void this.notificationsService
      .notifyAdminsNewOrder({
        orderId: order.id,
        orderRef: order.reference,
        customerId: p.ownerUserId,
        serviceLabel:
          p.flow === 'logistics_delivery' ? 'Laundry delivery' : 'Laundry pickup',
        amountNaira: nairaEquivalent,
        pickupAddress: p.fromAddress,
        awaitingPayment: true,
      })
      .catch((e) =>
        this.logger.warn(`Admin new-order notice failed: ${e?.message ?? e}`),
      );

    return this.present(order);
  }

  private present(order: Order) {
    return {
      id: order.id,
      reference: order.reference,
      flow: order.flow,
      requesterType: order.requesterType,
      paymentTiming: order.paymentTiming ?? 'on_creation',
      status: order.status,
      vendorId: order.vendorId,
      recipient: order.recipient,
      counterparty: order.logisticsCounterparty,
      transportWp: order.transportEstimateWp,
      mobilityFeeWp: order.mobilityFeeWp,
      totalWP: order.totalWP,
      nairaEquivalent: order.nairaEquivalentSnapshot,
      trackingToken: order.trackingToken,
      parentOrderId: order.parentOrderId,
      scheduledPickupAt: order.scheduledPickupAt,
    };
  }

  private async loadLeg(orderId: string): Promise<Order> {
    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order || !isLogisticsFlow(order.flow)) throw new NotFoundException('Logistics leg not found');
    return order;
  }

  private async assertRep(order: Order, repUserId: string) {
    if (!order.repId) throw new BadRequestException('No rep assigned to this leg');
    // repId is the rep profile id; the rep endpoints resolve the caller to their rep
    // profile before calling, so we compare against that here.
    if (order.repId !== repUserId) throw new ForbiddenException('You are not assigned to this leg');
  }

  private async setStatus(
    order: Order,
    to: OrderStatus,
    actorId: string,
    note: string,
    role: 'rep' | 'admin' = 'rep',
  ) {
    const from = order.status;
    order.status = to;
    await this.orderRepo.save(order);
    await this.orderRepo.manager.save(
      this.orderRepo.manager.create(OrderStatusHistory, {
        orderId: order.id, fromStatus: from, toStatus: to,
        triggeredBy: actorId, triggeredByRole: role, note,
      }),
    );
    return order;
  }

  private requireRecipient(r?: LogisticsRecipient): LogisticsRecipient {
    if (!r || !r.name || !r.phone || !r.address || r.latitude == null || r.longitude == null) {
      throw new BadRequestException('Recipient name, phone, address and coordinates are required');
    }
    return r;
  }

  /**
   * Load a vendor that has a saved shop location. Verification is required only
   * when the vendor is a *counterparty* (someone else's shop the rep interacts
   * with); a vendor booking their *own* leg does not need to be verified yet —
   * verification/pricing are non-blocking onboarding tasks, but a shop location
   * is always required because it anchors the pickup/delivery geometry.
   */
  private async loadVendorWithLocation(vendorId: string, requireVerified: boolean): Promise<Vendor> {
    const vendor = await this.vendorRepo.findOne({ where: { id: vendorId } });
    if (!vendor) throw new BadRequestException('Vendor not found');
    if (requireVerified && vendor.verificationStatus !== VendorVerificationStatus.VERIFIED) {
      throw new BadRequestException('Vendor is not available');
    }
    if (vendor.latitude == null || vendor.longitude == null) {
      throw new BadRequestException('Vendor has no saved shop location');
    }
    return vendor;
  }

  /** Counterparty vendor (not the requester) — must be verified. */
  private requireLocatedVendor(vendorId: string): Promise<Vendor> {
    return this.loadVendorWithLocation(vendorId, true);
  }

  /** The requester's own vendor — located, ownership-checked, verification not required. */
  private async requireLocatedVendorOwnedBy(vendorId: string, userId: string): Promise<Vendor> {
    const vendor = await this.loadVendorWithLocation(vendorId, false);
    if (vendor.userId !== userId) throw new ForbiddenException('You can only create logistics for your own vendor account');
    return vendor;
  }

  private generateReference(): string {
    return `WM-LOG-${Date.now().toString(36).toUpperCase().slice(-6)}${Math.floor(Math.random() * 36).toString(36).toUpperCase()}`;
  }

  /**
   * A short, human-typeable tracking code, unique across orders. Retries on the
   * (rare) collision against the unique `tracking_token` column rather than
   * relying on probability alone, since 6 chars is small enough to matter.
   */
  private async generateTrackingToken(): Promise<string> {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const code = makeTrackingCode();
      const clash = await this.orderRepo.findOne({
        where: { trackingToken: code },
        select: { id: true },
      });
      if (!clash) return code;
    }
    throw new BadRequestException('Could not allocate a tracking code, please retry');
  }
}
