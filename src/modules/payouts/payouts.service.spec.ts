// Factory-mock the dependency service modules so their (heavy, partly ESM)
// transitive import graphs never load — this is a focused unit test and every
// dependency is injected as a plain mock below. Factory mocks (unlike bare
// jest.mock) never require the real module, so the satori/uuid chains are skipped.
jest.mock('../vendors/vendors.service', () => ({ VendorsService: class {} }));
jest.mock('../reps/reps.service', () => ({ RepsService: class {} }));
jest.mock('../platform-config/platform-config.service', () => ({ PlatformConfigService: class {} }));
jest.mock('../payments/paystack.service', () => ({ PaystackService: class {} }));
jest.mock('../notifications/notifications.service', () => ({ NotificationsService: class {} }));
jest.mock('../audit/audit.service', () => ({ AuditService: class {} }));

import { BadRequestException } from '@nestjs/common';
import { PayoutsService } from './payouts.service';
import { PayoutStatus } from '../../common/enums/payout-status.enum';
import { LedgerSource } from '../../common/enums/ledger-source.enum';

/**
 * Money-critical unit tests for rep self-service payouts: request guardrails and
 * the approve → debit → Paystack → (success | failure-and-restore) flow.
 */
describe('PayoutsService — rep payouts', () => {
  let service: PayoutsService;

  let payoutRepo: { findOne: jest.Mock; create: jest.Mock; save: jest.Mock };
  let repsService: {
    getWallet: jest.Mock;
    findOne: jest.Mock;
    debitWallet: jest.Mock;
    creditWallet: jest.Mock;
  };
  let platformConfig: { getConfig: jest.Mock };
  let paystack: { createTransferRecipient: jest.Mock; initiateTransfer: jest.Mock };
  let notifications: {
    notifyNewRepPayoutRequest: jest.Mock;
    notifyRepPayoutApproved: jest.Mock;
    notifyRepPayoutFailed: jest.Mock;
  };
  let audit: { recordWithActor: jest.Mock };

  const bankDto = {
    amountWP: 500,
    bankCode: '044',
    accountNumber: '0123456789',
    accountName: 'Ada Obi',
  };

  beforeEach(() => {
    payoutRepo = {
      findOne: jest.fn(),
      create: jest.fn((data: unknown) => data),
      save: jest.fn(async (p: any) => ({ id: 'payout-1', ...p })),
    };
    repsService = {
      getWallet: jest.fn(),
      findOne: jest.fn().mockResolvedValue({ user: { fullName: 'Ada Obi' } }),
      debitWallet: jest.fn().mockResolvedValue(undefined),
      creditWallet: jest.fn().mockResolvedValue(undefined),
    };
    platformConfig = { getConfig: jest.fn().mockResolvedValue({ payoutRateNairaPerWP: 9 }) };
    paystack = {
      createTransferRecipient: jest.fn().mockResolvedValue('RCP_1'),
      initiateTransfer: jest.fn(),
    };
    notifications = {
      notifyNewRepPayoutRequest: jest.fn(),
      notifyRepPayoutApproved: jest.fn(),
      notifyRepPayoutFailed: jest.fn(),
    };
    audit = { recordWithActor: jest.fn() };

    service = new PayoutsService(
      payoutRepo as any,
      {} as any, // vendorsService
      repsService as any,
      platformConfig as any,
      paystack as any,
      notifications as any,
      audit as any,
    );
  });

  describe('requestRepPayout', () => {
    it('rejects when the wallet balance is insufficient', async () => {
      repsService.getWallet.mockResolvedValue({ status: 'active', balance: 100 });
      await expect(service.requestRepPayout('rep-1', bankDto)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('rejects a frozen wallet', async () => {
      repsService.getWallet.mockResolvedValue({ status: 'frozen', balance: 10000 });
      await expect(service.requestRepPayout('rep-1', bankDto)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('rejects a second request while one is already open', async () => {
      repsService.getWallet.mockResolvedValue({ status: 'active', balance: 10000 });
      payoutRepo.findOne.mockResolvedValue({ id: 'open-1', status: PayoutStatus.PENDING });
      await expect(service.requestRepPayout('rep-1', bankDto)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('creates a pending rep payout and notifies admin', async () => {
      repsService.getWallet.mockResolvedValue({ status: 'active', balance: 10000 });
      payoutRepo.findOne.mockResolvedValue(null);

      const saved = await service.requestRepPayout('rep-1', bankDto);

      expect(payoutRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          beneficiaryType: 'rep',
          repId: 'rep-1',
          amountWP: 500,
          nairaAmount: 4500, // 500 WP * ₦9
          status: PayoutStatus.PENDING,
        }),
      );
      expect(saved.id).toBe('payout-1');
      expect(notifications.notifyNewRepPayoutRequest).toHaveBeenCalledWith(
        expect.objectContaining({ repId: 'rep-1', nairaAmount: 4500 }),
      );
    });
  });

  describe('approvePayout (rep)', () => {
    const repPayout = () => ({
      id: 'payout-1',
      status: PayoutStatus.PENDING,
      beneficiaryType: 'rep',
      repId: 'rep-1',
      vendorId: null,
      amountWP: 500,
      nairaAmount: 4500,
      bankCode: '044',
      accountNumber: '0123456789',
      accountName: 'Ada Obi',
    });

    it('debits the rep wallet and completes on a successful transfer', async () => {
      payoutRepo.findOne.mockResolvedValue(repPayout());
      paystack.initiateTransfer.mockResolvedValue({ transferCode: 'TRF_1', status: 'success' });

      const result = await service.approvePayout('payout-1', 'admin-1');

      expect(repsService.debitWallet).toHaveBeenCalledWith(
        'rep-1',
        500,
        LedgerSource.REP_PAYOUT,
        expect.any(String),
        expect.objectContaining({ reference: 'payout-1' }),
      );
      expect(result.status).toBe(PayoutStatus.COMPLETED);
      expect(notifications.notifyRepPayoutApproved).toHaveBeenCalled();
      expect(audit.recordWithActor).toHaveBeenCalledWith(
        'admin-1',
        expect.objectContaining({ action: 'payout.rep.approved' }),
      );
    });

    it('restores the rep balance and marks FAILED when the transfer errors', async () => {
      payoutRepo.findOne.mockResolvedValue(repPayout());
      paystack.initiateTransfer.mockRejectedValue(new Error('Paystack down'));

      const result = await service.approvePayout('payout-1', 'admin-1');

      expect(result.status).toBe(PayoutStatus.FAILED);
      expect(repsService.creditWallet).toHaveBeenCalledWith(
        'rep-1',
        500,
        LedgerSource.PAYOUT_REVERSAL,
        expect.any(String),
        expect.objectContaining({ countAsEarning: false }),
      );
      expect(notifications.notifyRepPayoutFailed).toHaveBeenCalled();
      expect(audit.recordWithActor).toHaveBeenCalledWith(
        'admin-1',
        expect.objectContaining({ action: 'payout.rep.failed' }),
      );
    });
  });
});
