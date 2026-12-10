import { ReferralsService } from './referrals.service';

/**
 * Unit tests for the customer-triggered off-platform vendor invite. The invite must
 * carry the customer's referral code (so a later signup is attributed to them) and be
 * strictly non-blocking — a channel failure must never surface to the caller, because
 * the customer's booking does not depend on invite delivery.
 */
describe('ReferralsService — inviteVendor', () => {
  let service: ReferralsService;
  let codes: { findOne: jest.Mock; save: jest.Mock; create: jest.Mock };
  let users: { findOne: jest.Mock };
  let notifications: { sendVendorReferralInvite: jest.Mock };
  let configService: { get: jest.Mock };

  beforeEach(() => {
    codes = {
      findOne: jest.fn().mockResolvedValue({ code: 'ABC123', ownerUserId: 'cust-1', ownerType: 'customer' }),
      save: jest.fn(),
      create: jest.fn(),
    };
    users = { findOne: jest.fn().mockResolvedValue({ id: 'cust-1', fullName: 'Ada Customer' }) };
    notifications = { sendVendorReferralInvite: jest.fn().mockResolvedValue(undefined) };
    configService = { get: jest.fn().mockReturnValue('https://app.washermann.com') };

    service = new ReferralsService(
      codes as any,
      {} as any, // referrals
      {} as any, // rules
      users as any,
      {} as any, // platformConfigService
      configService as any,
      notifications as any,
    );
  });

  it('dispatches an invite whose link carries the customer referral code', async () => {
    const res = await service.inviteVendor('cust-1', {
      name: 'Mama Nkechi Laundry',
      phone: '+2348030000000',
      email: 'shop@example.com',
    });

    expect(res).toEqual(expect.objectContaining({ success: true, referralCode: 'ABC123' }));
    expect(notifications.sendVendorReferralInvite).toHaveBeenCalledTimes(1);
    const arg = notifications.sendVendorReferralInvite.mock.calls[0][0];
    expect(arg.inviteLink).toContain('/signup?ref=ABC123');
    expect(arg.inviterName).toBe('Ada Customer');
    // No explicit channels → all three offered (the sender skips those lacking contact details).
    expect(arg.channels).toEqual(['email', 'whatsapp', 'sms']);
  });

  it('honours an explicit channel subset', async () => {
    await service.inviteVendor('cust-1', {
      name: 'Shop',
      phone: '+2348030000000',
      channels: ['sms'],
    });
    expect(notifications.sendVendorReferralInvite.mock.calls[0][0].channels).toEqual(['sms']);
  });

  it('never throws when dispatch fails (non-blocking)', async () => {
    notifications.sendVendorReferralInvite.mockRejectedValue(new Error('provider down'));
    await expect(
      service.inviteVendor('cust-1', { name: 'Shop', phone: '+2348030000000' }),
    ).resolves.toEqual(expect.objectContaining({ success: true }));
  });
});
