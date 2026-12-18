// satori-html (pulled in transitively via OrdersService → ReceiptsService for PDF
// rendering) has an exports map Jest's resolver can't follow; this service never
// renders receipts, so shim it so the import chain loads under test.
jest.mock('satori-html', () => ({ html: jest.fn() }));

import { ForbiddenException } from '@nestjs/common';
import { LogisticsService } from './logistics.service';
import { Order } from '../../database/entities/order.entity';

/**
 * Unit tests for the customer-initiated logistics booking engine. They pin the two
 * things that are easy to get wrong and expensive if wrong: the geometry/flow mapping
 * per service (collect / send / round_trip) and the persistence of the off-platform
 * vendor counterparty. Pricing and area resolution are stubbed — the leg fee is proven
 * elsewhere; here we assert what gets written to the Order.
 */
describe('LogisticsService — customer bookings', () => {
  let service: LogisticsService;
  let created: any[];

  let orderRepo: { findOne: jest.Mock; update: jest.Mock };
  let vendorRepo: { findOne: jest.Mock };
  let userRepo: { findOne: jest.Mock };
  let ordersService: { findOne: jest.Mock };

  const customer = { address: '12 Customer St, Lagos', latitude: 6.5, longitude: 3.4 };
  const offPlatformVendor = {
    name: 'Mama Nkechi Laundry',
    phone: '+2348030000000',
    address: '9 Shop Rd, Lagos',
    latitude: 6.6,
    longitude: 3.5,
  };

  beforeEach(() => {
    created = [];
    orderRepo = { findOne: jest.fn().mockResolvedValue(null), update: jest.fn() };
    vendorRepo = { findOne: jest.fn() };
    userRepo = {
      findOne: jest
        .fn()
        .mockResolvedValue({ id: 'guest-1', fullName: 'Tunde Ogun', phone: '+2348090000000' }),
    };
    ordersService = { findOne: jest.fn() };

    const manager = {
      create: jest.fn((_entity: unknown, data: any) => {
        // Only capture Order rows (ignore OrderStatusHistory).
        if (_entity === Order) created.push(data);
        return data;
      }),
      save: jest.fn(async (entity: unknown) => entity),
    };
    const dataSource = {
      transaction: jest.fn(async (cb: (m: typeof manager) => unknown) => cb(manager)),
    };

    const transportService = {
      legFee: jest.fn().mockResolvedValue({ transportWp: 100, transportNgn: 500, distanceKm: 3 }),
    };
    const platformConfigService = {
      getConfig: jest.fn().mockResolvedValue({ logisticsMobilityFeeNgn: 100, logisticsMobilityFeePercent: 10 }),
    };
    const pricingService = {
      getActiveConversionRate: jest.fn().mockResolvedValue({ pointsPerUnit: 1, id: 'rate-1' }),
    };
    const areasService = {
      resolveAreaForPoint: jest
        .fn()
        .mockResolvedValue({ area: { id: 'area-1' }, covered: true, location: { id: 'loc-1' } }),
    };
    const walletsService = { getOrCreateWallet: jest.fn().mockResolvedValue({}) };

    service = new LogisticsService(
      orderRepo as any,
      vendorRepo as any,
      userRepo as any,
      transportService as any,
      platformConfigService as any,
      pricingService as any,
      areasService as any,
      ordersService as any,
      {} as any, // orderFundingService
      walletsService as any,
      { notifyAdminsNewOrder: jest.fn().mockResolvedValue({ notified: 0 }) } as any, // notificationsService
      dataSource as any,
    );
  });

  describe('createCustomerBooking — off-platform vendor', () => {
    it('collect: vendor → customer, counterparty persisted, vendorId null', async () => {
      await service.createCustomerBooking('cust-1', {
        service: 'collect',
        onPlatform: false,
        vendor: offPlatformVendor,
        customer,
      });

      expect(created).toHaveLength(1);
      const leg = created[0];
      expect(leg.flow).toBe('logistics_delivery');
      expect(leg.requesterType).toBe('customer');
      expect(leg.vendorId).toBeNull();
      // Pickup is the shop, dropoff is the customer.
      expect(leg.pickupLatitude).toBe(offPlatformVendor.latitude);
      expect(leg.dropoffLatitude).toBe(customer.latitude);
      expect(leg.logisticsCounterparty).toEqual(offPlatformVendor);
    });

    it('send: customer → vendor, counterparty persisted', async () => {
      await service.createCustomerBooking('cust-1', {
        service: 'send',
        onPlatform: false,
        vendor: offPlatformVendor,
        customer,
      });

      const leg = created[0];
      expect(leg.flow).toBe('logistics_collect');
      // Pickup is the customer, dropoff is the shop.
      expect(leg.pickupLatitude).toBe(customer.latitude);
      expect(leg.dropoffLatitude).toBe(offPlatformVendor.latitude);
      expect(leg.logisticsCounterparty).toEqual(offPlatformVendor);
    });

    it('round_trip: books a collect leg flagged roundTrip', async () => {
      await service.createCustomerBooking('cust-1', {
        service: 'round_trip',
        onPlatform: false,
        vendor: offPlatformVendor,
        customer,
      });

      const leg = created[0];
      expect(leg.flow).toBe('logistics_collect');
      expect(leg.pricingSnapshot.roundTrip).toBe(true);
      expect(leg.logisticsCounterparty).toEqual(offPlatformVendor);
    });

    it('rejects an incomplete off-platform vendor', async () => {
      await expect(
        service.createCustomerBooking('cust-1', {
          service: 'collect',
          onPlatform: false,
          vendor: { ...offPlatformVendor, phone: '' },
          customer,
        }),
      ).rejects.toThrow();
    });
  });

  describe('createCustomerBooking — platform vendor', () => {
    it('uses the vendor record, no counterparty', async () => {
      vendorRepo.findOne.mockResolvedValue({
        id: 'vendor-1',
        latitude: 6.7,
        longitude: 3.6,
        businessName: 'Sparkle Wash',
        verificationStatus: 'verified',
      });

      await service.createCustomerBooking('cust-1', {
        service: 'collect',
        onPlatform: true,
        vendorId: 'vendor-1',
        customer,
      });

      const leg = created[0];
      expect(leg.vendorId).toBe('vendor-1');
      expect(leg.pickupLatitude).toBe(6.7); // the vendor shop
      expect(leg.logisticsCounterparty).toBeNull();
    });
  });

  describe('createGuestLeg — operator shop counterparty', () => {
    const guestInput = {
      shopAddress: '21 Operator Ave, Lagos',
      shopLatitude: 6.61,
      shopLongitude: 3.51,
      recipient: {
        name: 'Monza',
        phone: '+2348033865835',
        address: '30 Festac Access Rd, Lagos',
        latitude: 6.47,
        longitude: 3.29,
      },
    };

    it('persists the guest operator’s name and phone as the shop counterparty', async () => {
      await service.createGuestLeg('guest-1', { flow: 'logistics_delivery', ...guestInput });

      expect(userRepo.findOne).toHaveBeenCalledWith({ where: { id: 'guest-1' } });
      const leg = created[0];
      expect(leg.requesterType).toBe('guest');
      expect(leg.vendorId).toBeNull();
      expect(leg.logisticsCounterparty).toEqual({
        name: 'Tunde Ogun',
        phone: '+2348090000000',
        address: guestInput.shopAddress,
        latitude: guestInput.shopLatitude,
        longitude: guestInput.shopLongitude,
      });
    });

    it('falls back to "Operator shop" when the guest has no real name', async () => {
      userRepo.findOne.mockResolvedValue({ id: 'guest-2', fullName: 'Guest', phone: '+2348091111111' });

      await service.createGuestLeg('guest-2', { flow: 'logistics_collect', ...guestInput });

      const leg = created[0];
      expect(leg.logisticsCounterparty.name).toBe('Operator shop');
      expect(leg.logisticsCounterparty.phone).toBe('+2348091111111');
    });
  });

  describe('markReadyToDeliver — authorization + off-platform return leg', () => {
    const collectLeg = {
      id: 'collect-1',
      customerId: 'cust-1',
      flow: 'logistics_collect',
      requesterType: 'customer',
      vendorId: null,
      recipient: null,
      logisticsCounterparty: offPlatformVendor,
      pickupLatitude: customer.latitude,
      pickupLongitude: customer.longitude,
      pickupAddress: customer.address,
      pricingSnapshot: { roundTrip: true },
    };

    it('rejects a non-owner, non-admin caller', async () => {
      ordersService.findOne.mockResolvedValue(collectLeg);
      await expect(service.markReadyToDeliver('collect-1', 'someone-else')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('owner spawns the return leg from the off-platform shop back to the customer', async () => {
      ordersService.findOne.mockResolvedValue(collectLeg);
      orderRepo.findOne.mockResolvedValue(null); // no existing return leg + token uniqueness

      await service.markReadyToDeliver('collect-1', 'cust-1');

      const ret = created[0];
      expect(ret.flow).toBe('logistics_delivery');
      expect(ret.parentOrderId).toBe('collect-1');
      // Return trip: shop → customer.
      expect(ret.pickupLatitude).toBe(offPlatformVendor.latitude);
      expect(ret.dropoffLatitude).toBe(customer.latitude);
      expect(orderRepo.update).toHaveBeenCalledWith('collect-1', expect.objectContaining({ readyToDeliverAt: expect.any(Date) }));
    });

    it('admin may trigger it on the customer’s behalf', async () => {
      ordersService.findOne.mockResolvedValue(collectLeg);
      orderRepo.findOne.mockResolvedValue(null);

      await expect(
        service.markReadyToDeliver('collect-1', 'admin-9', { asAdmin: true }),
      ).resolves.toBeDefined();
      // The return leg stays owned by the original customer, not the admin.
      expect(created[0].customerId).toBe('cust-1');
    });
  });

  describe('trackDetails — owner tracking payload', () => {
    beforeEach(() => {
      (orderRepo as any).manager = { find: jest.fn().mockResolvedValue([]) };
    });

    it('returns status, flow, schedule, rider and a de-duped chronological timeline', async () => {
      const scheduled = new Date('2026-12-18T09:00:00Z');
      orderRepo.findOne.mockResolvedValue({
        id: 'o1',
        reference: 'WM-LOG-1',
        flow: 'logistics_delivery',
        status: 'rep_en_route_pickup',
        customerId: 'cust-1',
        scheduledPickupAt: scheduled,
        rep: { user: { fullName: 'Rider Joe' } },
      });
      (orderRepo as any).manager.find.mockResolvedValue([
        { toStatus: 'pending_payment', createdAt: new Date('2026-12-17T10:00:00Z') },
        { toStatus: 'paid', createdAt: new Date('2026-12-17T10:01:00Z') },
        { toStatus: 'paid', createdAt: new Date('2026-12-17T10:02:00Z') }, // duplicate dropped
        { toStatus: 'rep_assigned', createdAt: new Date('2026-12-17T10:05:00Z') },
      ]);

      const res = await service.trackDetails('WM-LOG-1', 'cust-1');

      expect(res.status).toBe('rep_en_route_pickup');
      expect(res.flow).toBe('logistics_delivery');
      expect(res.scheduledPickupAt).toBe(scheduled);
      expect(res.rep).toEqual({ fullName: 'Rider Joe' });
      expect(res.stages.map((s) => s.status)).toEqual([
        'pending_payment',
        'paid',
        'rep_assigned',
      ]);
    });

    it('returns a null rider when none is assigned yet', async () => {
      orderRepo.findOne.mockResolvedValue({
        id: 'o1',
        reference: 'WM-LOG-1',
        flow: 'logistics_collect',
        status: 'paid',
        customerId: 'cust-1',
        scheduledPickupAt: null,
        rep: null,
      });
      const res = await service.trackDetails('WM-LOG-1', 'cust-1');
      expect(res.rep).toBeNull();
    });

    it('rejects a caller who does not own the leg', async () => {
      orderRepo.findOne.mockResolvedValue({
        id: 'o1',
        reference: 'WM-LOG-1',
        flow: 'logistics_delivery',
        status: 'paid',
        customerId: 'someone-else',
        rep: null,
      });
      await expect(service.trackDetails('WM-LOG-1', 'cust-1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('404s an unknown token', async () => {
      orderRepo.findOne.mockResolvedValue(null);
      await expect(service.trackDetails('NOPE', 'cust-1')).rejects.toThrow();
    });
  });
});
