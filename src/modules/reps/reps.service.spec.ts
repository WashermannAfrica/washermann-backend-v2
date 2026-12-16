import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { RepsService } from './reps.service';
import { RepPseudoWallet } from '../../database/entities/rep-pseudo-wallet.entity';
import { RepPseudoLedgerEntry } from '../../database/entities/rep-pseudo-ledger-entry.entity';
import { LedgerSource } from '../../common/enums/ledger-source.enum';

/**
 * Money-critical unit tests for the rep commission wallet. These focus on the
 * atomic credit/debit guarantees: idempotent per-order credits, overdraw and
 * frozen-wallet rejection.
 */
describe('RepsService — commission wallet', () => {
  let service: RepsService;

  // A fake EntityManager whose findOne/save/create we can drive per test.
  let manager: {
    findOne: jest.Mock;
    save: jest.Mock;
    create: jest.Mock;
  };

  const makeWallet = (over: Partial<RepPseudoWallet> = {}): RepPseudoWallet =>
    ({
      id: 'wallet-1',
      repId: 'rep-1',
      balance: 1000,
      totalEarned: 1000,
      status: 'active',
      cycleStartedAt: null,
      ...over,
    }) as RepPseudoWallet;

  beforeEach(() => {
    manager = {
      findOne: jest.fn(),
      // echo the entity back so we can assert on the mutated wallet
      save: jest.fn(async (entity: unknown) => entity),
      create: jest.fn((_entity: unknown, data: unknown) => data),
    };

    const dataSource = {
      transaction: jest.fn(async (cb: (m: typeof manager) => unknown) => cb(manager)),
    };

    service = new RepsService(
      {} as any, // repRepository
      {} as any, // walletRepository
      {} as any, // ledgerRepository
      {} as any, // userRepository
      dataSource as any,
      {} as any, // areasService
      {} as any, // platformConfigService
    );
  });

  describe('creditWallet', () => {
    it('credits the balance and writes one ledger entry', async () => {
      const wallet = makeWallet({ balance: 1000, totalEarned: 1000 });
      // 1st findOne → wallet (locked); no idempotency lookup because no orderId.
      manager.findOne.mockResolvedValueOnce(wallet);

      const result = await service.creditWallet(
        'rep-1',
        500,
        LedgerSource.REP_EARNING,
        'Order completion',
      );

      expect(result.balance).toBe(1500);
      expect(result.totalEarned).toBe(1500);
      // wallet save + ledger save
      expect(manager.save).toHaveBeenCalledTimes(2);
      expect(manager.create).toHaveBeenCalledWith(
        RepPseudoLedgerEntry,
        expect.objectContaining({ type: 'credit', amount: 500, balanceAfter: 1500 }),
      );
    });

    it('is idempotent per (orderId, source): a duplicate credit is skipped', async () => {
      const wallet = makeWallet({ balance: 1000, totalEarned: 1000 });
      manager.findOne
        .mockResolvedValueOnce(wallet) // wallet lock
        .mockResolvedValueOnce({ id: 'existing-entry' }); // existing ledger row

      const result = await service.creditWallet(
        'rep-1',
        500,
        LedgerSource.REP_EARNING,
        'Order completion (retry)',
        { orderId: 'order-1' },
      );

      // balance unchanged, no new rows written
      expect(result.balance).toBe(1000);
      expect(result.totalEarned).toBe(1000);
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('does not inflate totalEarned when countAsEarning is false (reversal)', async () => {
      const wallet = makeWallet({ balance: 500, totalEarned: 1000 });
      manager.findOne.mockResolvedValueOnce(wallet);

      const result = await service.creditWallet(
        'rep-1',
        500,
        LedgerSource.PAYOUT_REVERSAL,
        'Payout failed — restored',
        { reference: 'payout-1', countAsEarning: false },
      );

      expect(result.balance).toBe(1000);
      expect(result.totalEarned).toBe(1000); // unchanged
    });

    it('rejects a credit to a frozen wallet', async () => {
      manager.findOne.mockResolvedValueOnce(makeWallet({ status: 'frozen' }));
      await expect(
        service.creditWallet('rep-1', 500, LedgerSource.REP_EARNING, 'x'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('debitWallet', () => {
    it('debits the balance and writes a debit ledger entry', async () => {
      const wallet = makeWallet({ balance: 1000 });
      manager.findOne.mockResolvedValueOnce(wallet);

      const result = await service.debitWallet(
        'rep-1',
        300,
        LedgerSource.REP_PAYOUT,
        'Payout approved',
        { reference: 'payout-1' },
      );

      expect(result.balance).toBe(700);
      expect(manager.create).toHaveBeenCalledWith(
        RepPseudoLedgerEntry,
        expect.objectContaining({ type: 'debit', amount: 300, balanceAfter: 700 }),
      );
    });

    it('rejects an overdraw (insufficient balance)', async () => {
      manager.findOne.mockResolvedValueOnce(makeWallet({ balance: 100 }));
      await expect(
        service.debitWallet('rep-1', 500, LedgerSource.REP_PAYOUT, 'x'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a debit from a frozen wallet', async () => {
      manager.findOne.mockResolvedValueOnce(makeWallet({ status: 'frozen' }));
      await expect(
        service.debitWallet('rep-1', 100, LedgerSource.REP_PAYOUT, 'x'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
