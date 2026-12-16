// Factory-mock AuditService so its (heavy, partly ESM) transitive import graph
// never loads — this is a focused unit test and every dependency is injected as a
// plain mock below.
jest.mock('../audit/audit.service', () => ({ AuditService: class {} }));

import { BadRequestException, NotFoundException } from '@nestjs/common';
import { WalletsService } from './wallets.service';
import { LedgerSource } from '../../common/enums/ledger-source.enum';

/**
 * Money-critical unit tests for WalletsService.credit, focused on the idempotency
 * guard that protects payment settlement against a webhook redelivery (or a verify
 * fallback racing the webhook) crediting the same reference twice.
 */
describe('WalletsService.credit — idempotency', () => {
  let service: WalletsService;
  let audit: { recordWithActor: jest.Mock };

  // A query-runner whose locked wallet fetch (the one that passes `lock`) returns
  // `wallet`, and whose idempotency lookup (no `lock`) returns `existingLedger`.
  let wallet: { id: string; userId: string; balance: number; isActive: boolean };
  let existingLedger: unknown;
  let created: any[];
  let committed: boolean;
  let rolledBack: boolean;

  const makeQueryRunner = () => {
    committed = false;
    rolledBack = false;
    created = [];
    const manager = {
      findOne: jest.fn(async (_entity: unknown, opts: any) => {
        if (opts?.lock) return wallet; // the locked wallet row fetch
        return existingLedger; // the idempotency lookup
      }),
      create: jest.fn((_entity: unknown, data: any) => {
        const row = { ...data };
        created.push(row);
        return row;
      }),
      save: jest.fn(async (_entity: unknown, row: any) => row),
    };
    return {
      connect: jest.fn().mockResolvedValue(undefined),
      startTransaction: jest.fn().mockResolvedValue(undefined),
      commitTransaction: jest.fn(async () => {
        committed = true;
      }),
      rollbackTransaction: jest.fn(async () => {
        rolledBack = true;
      }),
      release: jest.fn().mockResolvedValue(undefined),
      get isTransactionActive() {
        return !committed && !rolledBack;
      },
      manager,
    };
  };

  beforeEach(() => {
    wallet = { id: 'wallet-1', userId: 'user-1', balance: 1000, isActive: true };
    existingLedger = null;
    audit = { recordWithActor: jest.fn() };

    const dataSource = { createQueryRunner: jest.fn(() => makeQueryRunner()) };

    service = new WalletsService(
      {} as any, // walletRepo
      {} as any, // ledgerRepo
      {} as any, // txRepo
      dataSource as any,
      audit as any,
    );
  });

  const creditOpts = (over: Record<string, unknown> = {}) => ({
    userId: 'user-1',
    amount: 500,
    source: LedgerSource.TOPUP,
    reference: 'wm_ref_1',
    description: 'Top-up',
    ...over,
  });

  it('skips the credit and returns the existing entry when the reference was already credited', async () => {
    existingLedger = { id: 'ledger-existing', amount: 500 };

    const result = await service.credit(creditOpts({ idempotent: true }));

    expect(result).toBe(existingLedger as any);
    expect(created).toHaveLength(0); // no new ledger row
    expect(wallet.balance).toBe(1000); // balance untouched
    expect(audit.recordWithActor).not.toHaveBeenCalled(); // no movement audited
  });

  it('credits normally when idempotent is set but no prior entry exists', async () => {
    existingLedger = null;

    const result = await service.credit(creditOpts({ idempotent: true }));

    expect(created).toHaveLength(1);
    expect((result as any).amount).toBe(500);
    expect((result as any).balanceBefore).toBe(1000);
    expect((result as any).balanceAfter).toBe(1500);
    expect(wallet.balance).toBe(1500);
    expect(audit.recordWithActor).toHaveBeenCalledTimes(1);
  });

  it('does NOT dedupe when idempotent is not set, even if a matching entry exists', async () => {
    existingLedger = { id: 'ledger-existing', amount: 500 };

    const result = await service.credit(creditOpts()); // no idempotent flag

    expect(created).toHaveLength(1); // credited anyway (opt-in only)
    expect((result as any).balanceAfter).toBe(1500);
    expect(wallet.balance).toBe(1500);
  });

  it('rejects a non-positive amount and rolls back', async () => {
    await expect(
      service.credit(creditOpts({ amount: 0, idempotent: true })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(created).toHaveLength(0);
    expect(rolledBack).toBe(true);
  });

  it('rejects when the wallet does not exist', async () => {
    wallet = undefined as any;
    await expect(service.credit(creditOpts({ idempotent: true }))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(rolledBack).toBe(true);
  });
});
