import { VendorsService } from './vendors.service';
import { VendorVerificationStatus } from '../../common/enums/vendor-verification-status.enum';

/**
 * Focused tests for browseForCustomer's area resolution. The customer's manual
 * area override (the area assigned to their pickup address) must drive vendor
 * discovery, taking precedence over the raw-coordinate geofence, so the washermen
 * shown match the area on the address and the home header.
 */
describe('VendorsService.browseForCustomer', () => {
  const makeQb = (vendors: any[]) => {
    const qb: any = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue(vendors),
    };
    return qb;
  };

  const FESTAC = '35c20357-6831-4468-8d3f-c6913fcfa5ac';
  const ISOLO = '67cfb332-1086-4914-9137-95c98142fb3b';

  const build = (opts: {
    vendors?: any[];
    resolution?: any;
    findOne?: any;
  }) => {
    const vendorRepository: any = {
      createQueryBuilder: jest.fn(() => makeQb(opts.vendors ?? [])),
    };
    const areasService: any = {
      resolveAreaForPoint: jest.fn().mockResolvedValue(opts.resolution ?? null),
      findOne: jest.fn().mockImplementation(async () => {
        if (opts.findOne === null) throw new Error('not found');
        return opts.findOne ?? { id: FESTAC };
      }),
    };
    const service = new VendorsService(
      vendorRepository,
      {} as any, // documentRepository
      {} as any, // pricingRepository
      {} as any, // walletRepository
      {} as any, // ledgerRepository
      {} as any, // deductionRepository
      {} as any, // userRepository
      {} as any, // conversionRateRepository
      {} as any, // dataSource
      {} as any, // configService
      {} as any, // notificationsService
      {} as any, // redisService
      {} as any, // referralsService
      {} as any, // platformConfigService
      areasService,
    );
    return { service, vendorRepository, areasService };
  };

  const vendor = (id: string) => ({
    id,
    businessName: 'Best wash',
    logoUrl: null,
    rating: 4,
    ratingCount: 2,
    latitude: null,
    longitude: null,
  });

  it('browses the overridden area and marks it covered, without geofencing', async () => {
    // Pin sits outside coverage (Isolo), but the address is assigned to Festac.
    const { service, areasService } = build({
      vendors: [vendor('v1')],
      resolution: {
        area: { id: ISOLO },
        covered: false,
        location: { id: 'loc-isolo' },
      },
      findOne: { id: FESTAC },
    });

    const res = await service.browseForCustomer(6.4824, 3.3152, FESTAC);

    expect(areasService.findOne).toHaveBeenCalledWith(FESTAC);
    expect(areasService.resolveAreaForPoint).not.toHaveBeenCalled();
    expect(res.data.areaId).toBe(FESTAC);
    expect(res.data.covered).toBe(true);
    expect(res.data.vendors).toHaveLength(1);
  });

  it('falls back to the geofence when no override is given', async () => {
    const { service, areasService } = build({
      vendors: [vendor('v2')],
      resolution: {
        area: { id: FESTAC },
        covered: true,
        location: { id: 'loc-festac' },
      },
    });

    const res = await service.browseForCustomer(6.465, 3.287);

    expect(areasService.resolveAreaForPoint).toHaveBeenCalled();
    expect(areasService.findOne).not.toHaveBeenCalled();
    expect(res.data.areaId).toBe(FESTAC);
    expect(res.data.covered).toBe(true);
  });

  it('returns an empty list when the overridden area does not exist', async () => {
    const { service } = build({
      vendors: [vendor('v3')],
      findOne: null,
    });

    const res = await service.browseForCustomer(6.4824, 3.3152, 'bogus-id');

    expect(res.data.areaId).toBeNull();
    expect(res.data.covered).toBe(false);
    expect(res.data.vendors).toEqual([]);
  });
});
