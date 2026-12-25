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
