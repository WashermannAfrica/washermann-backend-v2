import { BadRequestException } from '@nestjs/common';
import { VendorsService } from './vendors.service';
import { VendorVerificationStatus } from '../../common/enums/vendor-verification-status.enum';

/**
 * A washerman must not become available to customers without a shop location:
 * reps need somewhere to deliver. update() enforces the pin whenever a vendor
 * (or an admin) flips is_available on.
 */
describe('VendorsService.update availability guard', () => {
  const build = (stored: Record<string, unknown>) => {
    const saved: Record<string, unknown>[] = [];
    const vendorRepository: any = {
      findOne: jest.fn().mockResolvedValue({
        id: 'v1',
        verificationStatus: VendorVerificationStatus.VERIFIED,
        latitude: null,
        longitude: null,
        ...stored,
      }),
      save: jest.fn().mockImplementation(async (v: any) => {
        saved.push(v);
        return v;
      }),
    };
    const service = new VendorsService(
      vendorRepository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { service, vendorRepository, saved };
  };

  it('rejects going available when the vendor has no shop pin', async () => {
    const { service, vendorRepository } = build({
      latitude: null,
      longitude: null,
    });
    await expect(
      service.update('v1', { isAvailable: true } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(vendorRepository.save).not.toHaveBeenCalled();
  });

  it('allows going available when a pin already exists', async () => {
    const { service, saved } = build({ latitude: 6.46, longitude: 3.3 });
    await service.update('v1', { isAvailable: true } as any);
    expect(saved[0].isAvailable).toBe(true);
  });

  it('allows going available when the pin is set in the same request', async () => {
    const { service, saved } = build({ latitude: null, longitude: null });
    await service.update('v1', {
      isAvailable: true,
      latitude: 6.46,
      longitude: 3.3,
    } as any);
    expect(saved[0].isAvailable).toBe(true);
    expect(saved[0].latitude).toBe(6.46);
  });
});
