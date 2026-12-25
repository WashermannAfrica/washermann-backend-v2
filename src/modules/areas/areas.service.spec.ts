import { AreasService } from './areas.service';

/**
 * Focused unit tests for the launch-waitlist opt-in. The service takes several
 * repositories; only the waitlist repository is exercised here, the rest are
 * inert stubs.
 */
describe('AreasService.joinCoverageWaitlist', () => {
  const makeQb = (existing: unknown) => ({
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue(existing),
  });

  const build = (existing: unknown) => {
    const qb = makeQb(existing);
    const waitlistRepo = {
      createQueryBuilder: jest.fn().mockReturnValue(qb),
      create: jest.fn((v) => v),
      save: jest.fn((v) => Promise.resolve(v)),
    };
    const stub = {} as never;
    const service = new AreasService(
      stub, // area
      stub, // location
      stub, // rep
      stub, // vendor
      stub, // order
      stub, // coverageGap
      waitlistRepo as never,
      stub, // dataSource
    );
    return { service, waitlistRepo, qb };
  };

  it('creates a new opt-in when none exists at that spot', async () => {
    const { service, waitlistRepo } = build(null);

    const res = await service.joinCoverageWaitlist('user-1', {
      latitude: 6.6018,
      longitude: 3.3515,
      addressText: '12 Marina',
      areaLabel: 'Lagos Island',
    });

    expect(res.alreadyJoined).toBe(false);
    expect(waitlistRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        latitude: 6.6018,
        longitude: 3.3515,
        notified: false,
      }),
    );
    expect(waitlistRepo.save).toHaveBeenCalledTimes(1);
  });

  it('updates the existing opt-in for the same rounded location (idempotent)', async () => {
    const existing = {
      id: 'w1',
      userId: 'user-1',
      addressText: null,
      areaLabel: null,
    };
    const { service, waitlistRepo } = build(existing);

    const res = await service.joinCoverageWaitlist('user-1', {
      latitude: 6.60181,
      longitude: 3.35149,
      addressText: 'Updated address',
    });

    expect(res.alreadyJoined).toBe(true);
    expect(waitlistRepo.create).not.toHaveBeenCalled();
    expect(waitlistRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'w1', addressText: 'Updated address' }),
    );
  });
});

/**
 * The effective serving area for an address: a manual override by id when
 * present, else resolved from the coordinates, else null.
 */
describe('AreasService.resolveEffectiveArea', () => {
  const area = {
    id: 'area-1',
    name: 'Lekki Phase 1',
    state: 'Lagos',
    transportFeeWP: 120,
    isActive: true,
  };

  const build = (opts: {
    areaById?: unknown;
    locations?: unknown[];
  }) => {
    const areaRepo = {
      findOne: jest.fn().mockResolvedValue(opts.areaById ?? null),
    };
    const locationQb = {
      innerJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue(opts.locations ?? []),
    };
    const locationRepo = {
      createQueryBuilder: jest.fn().mockReturnValue(locationQb),
    };
    const stub = {} as never;
    const service = new AreasService(
      areaRepo as never, // area
      locationRepo as never, // location
      stub, // rep
      stub, // vendor
      stub, // order
      stub, // coverageGap
      stub, // waitlist
      stub, // dataSource
    );
    return { service, areaRepo };
  };

  it('uses the manual override area when an areaId is set', async () => {
    const { service, areaRepo } = build({ areaById: area });

    const res = await service.resolveEffectiveArea('area-1', 1.23, 4.56);

    expect(areaRepo.findOne).toHaveBeenCalled();
    expect(res).toEqual({
      id: 'area-1',
      name: 'Lekki Phase 1',
      state: 'Lagos',
      transportFeeWP: 120,
      covered: true,
    });
  });

  it('falls back to coordinate resolution when no areaId is set', async () => {
    const loc = {
      centerLat: 6.4281,
      centerLng: 3.4219,
      radiusKm: 10,
      areaId: 'area-1',
      area,
    };
    const { service } = build({ locations: [loc] });

    const res = await service.resolveEffectiveArea(null, 6.4281, 3.4219);

    expect(res).toMatchObject({ id: 'area-1', covered: true });
  });

  it('returns null when there is neither an override nor resolvable coordinates', async () => {
    const { service } = build({});

    const res = await service.resolveEffectiveArea(null, null, null);

    expect(res).toBeNull();
  });
});
