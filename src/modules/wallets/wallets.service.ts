import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Wallet } from '../../database/entities/wallet.entity';
import { LedgerEntry } from '../../database/entities/ledger-entry.entity';
import { PaystackTransaction } from '../../database/entities/paystack-transaction.entity';
import { LedgerSource } from '../../common/enums/ledger-source.enum';
import { AdminCreditDto, AdminDebitDto } from './dto';
import { AuditService } from '../audit/audit.service';

/** Readable label for each ledger source, used in audit descriptions. */
const SOURCE_LABEL: Record<string, string> = {
  topup: 'top-up',
  order_payment: 'order payment',
  order_debit: 'order payment',
  refund: 'refund',
  cancellation_refund: 'cancellation refund',
  escrow_hold: 'escrow hold',
  escrow_release: 'escrow release',
  benefit_credit: 'company benefit',
  benefit_expiry: 'benefit expiry',
  admin_credit: 'admin credit',
  admin_debit: 'admin debit',
  coupon: 'coupon',
  gift_card: 'gift card',
};

// ── Internal credit/debit options ────────────────────────────────────────────

export interface CreditOptions {
  userId:                  string;
  amount:                  number;          // WashPoints — positive integer
  source:                  LedgerSource;
  reference?:              string | null;
  description:             string;
  conversionRateId?:       string | null;
  conversionRateSnapshot?: number | null;
  fiatAmountKobo?:         number | null;
  fiatCurrency?:           string | null;
  metadata?:               Record<string, unknown> | null;
  // When true (and a reference is supplied), the credit is idempotent: if a
  // credit with the same (source, reference) already exists for this wallet it is
  // returned instead of crediting again. Used by payment settlement so a webhook
  // redelivery or a verify-fallback racing the webhook cannot double-credit.
  idempotent?:             boolean;
}

export interface DebitOptions {
  userId:      string;
  amount:      number;
  source:      LedgerSource;
  reference?:  string | null;
  description: string;
  metadata?:   Record<string, unknown> | null;
}

@Injectable()
export class WalletsService {
  private readonly logger = new Logger(WalletsService.name);

  constructor(
    @InjectRepository(Wallet)
    private walletRepo: Repository<Wallet>,
    @InjectRepository(LedgerEntry)
    private ledgerRepo: Repository<LedgerEntry>,
    @InjectRepository(PaystackTransaction)
    private txRepo: Repository<PaystackTransaction>,
    @InjectDataSource()
    private dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  /** Emit a rich money-movement audit event (fire-and-forget, post-commit). */
  private emitWalletAudit(
    type: 'credit' | 'debit',
    opts: { userId: string; amount: number; source: string; reference?: string | null; fiatAmountKobo?: number | null; fiatCurrency?: string | null },
    walletId: string,
    balanceBefore: number,
    balanceAfter: number,
  ): void {
    const label = SOURCE_LABEL[opts.source] ?? opts.source.replace(/_/g, ' ');
    const fiat = opts.fiatAmountKobo ? ` (${opts.fiatCurrency ?? '₦'}${(opts.fiatAmountKobo / 100).toLocaleString()})` : '';
    const verb = type === 'credit' ? 'credited to' : 'debited from';
    const description =
      `${opts.amount.toLocaleString()} WP ${verb} wallet via ${label}${fiat} — balance ${balanceBefore.toLocaleString()} → ${balanceAfter.toLocaleString()}`;
    void this.audit.recordWithActor(opts.userId, {
      app: 'system',
      category: 'wallet',
      action: `wallet.${opts.source}`,
      description,
      targetType: 'wallet',
      targetId: walletId,
      metadata: {
        movement: type,
        amountWP: opts.amount,
        source: opts.source,
        reference: opts.reference ?? null,
        balanceBefore,
        balanceAfter,
        fiatAmountKobo: opts.fiatAmountKobo ?? null,
        fiatCurrency: opts.fiatCurrency ?? null,
      },
    });
  }

  // ─── Public: get or create ────────────────────────────────────────────────────

  async getOrCreateWallet(userId: string): Promise<Wallet> {
    let wallet = await this.walletRepo.findOne({ where: { userId } });
    if (!wallet) {
      wallet = this.walletRepo.create({ userId, balance: 0, fiatBalanceKobo: 0, isActive: true });
      await this.walletRepo.save(wallet);
      this.logger.log(`Wallet created for user ${userId}`);
    }
    return wallet;
  }

  // ─── Public: read operations ──────────────────────────────────────────────────

  async getWallet(userId: string) {
    const wallet = await this.getOrCreateWallet(userId);

    // Derive total fiat spent from successful Paystack transactions (no extra column needed)
    const totalFiatResult = await this.txRepo
      .createQueryBuilder('tx')
      .select('SUM(tx.amount_kobo)', 'total')
      .where('tx.user_id = :userId', { userId })
      .andWhere('tx.status = :status', { status: 'success' })
      .getRawOne<{ total: string | null }>();

    const totalFiatKobo = parseInt(totalFiatResult?.total ?? '0', 10);

    return {
      data: {
        id:           wallet.id,
        balance:      wallet.balance,               // WashPoints
        isActive:     wallet.isActive,
        totalFiatSpent: {
          currency:  'NGN',
          kobo:      totalFiatKobo,
          naira:     totalFiatKobo / 100,           // display helper
        },
        createdAt:    wallet.createdAt,
        updatedAt:    wallet.updatedAt,
      },
    };
  }

  async getLedger(userId: string, page = 1, limit = 20) {
    const wallet = await this.getOrCreateWallet(userId);

    const [entries, total] = await this.ledgerRepo.findAndCount({
      where:  { walletId: wallet.id },
      order:  { createdAt: 'DESC' },
      skip:   (page - 1) * limit,
      take:   limit,
    });

    // All-time in/out totals for the wallet, so the mobile history screen can
    // show a truthful summary (not just the sum of the loaded page). One grouped
    // scan over the wallet's entries; cheap and indexed on wallet_id.
    const totalsRaw = await this.ledgerRepo
      .createQueryBuilder('e')
      .select('e.type', 'type')
      .addSelect('COALESCE(SUM(e.amount), 0)', 'sum')
      .where('e.wallet_id = :walletId', { walletId: wallet.id })
      .groupBy('e.type')
      .getRawMany<{ type: 'credit' | 'debit'; sum: string }>();

    const totalIn = Number(
      totalsRaw.find((r) => r.type === 'credit')?.sum ?? 0,
    );
    const totalOut = Number(
      totalsRaw.find((r) => r.type === 'debit')?.sum ?? 0,
    );

    return {
      data: entries,
      meta: { total, page, limit, pages: Math.ceil(total / limit), totalIn, totalOut },
    };
  }

  // ─── Internal: atomic credit (used by PaystackService & BenefitsService) ─────

  /**
   * Atomically credit WashPoints to a wallet.
   * Acquires a pessimistic write lock on the wallet row before writing.
   * Rolls back on any error.
   */
  async credit(opts: CreditOptions): Promise<LedgerEntry> {
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();

    try {
      // Lock the wallet row — prevents concurrent writes
      const wallet = await qr.manager.findOne(Wallet, {
        where: { userId: opts.userId },
        lock:  { mode: 'pessimistic_write' },
      });

      if (!wallet) {
        throw new NotFoundException(`Wallet not found for user ${opts.userId}`);
      }
      if (!wallet.isActive) {
        throw new BadRequestException('Wallet is inactive');
      }

      // Idempotency: a prior credit with the same (source, reference) means this
      // settlement already ran. We hold the wallet row lock, so a concurrent credit
      // for the same wallet is serialized behind us and this check is reliable.
      if (opts.idempotent && opts.reference) {
        const existing = await qr.manager.findOne(LedgerEntry, {
          where: {
            walletId:  wallet.id,
            type:      'credit',
            source:    opts.source,
            reference: opts.reference,
          },
        });
        if (existing) {
          await qr.commitTransaction();
          this.logger.log(
            `CREDIT idempotent skip → user ${opts.userId} | src=${opts.source} | ref=${opts.reference} (already credited)`,
          );
          return existing;
        }
      }

      // Sanity: amount must be a positive integer
      if (!Number.isInteger(opts.amount) || opts.amount <= 0) {
        throw new BadRequestException('Credit amount must be a positive integer');
      }

      const balanceBefore = wallet.balance;
      const balanceAfter  = balanceBefore + opts.amount;

      // Write ledger entry (immutable)
      const entry = qr.manager.create(LedgerEntry, {
        walletId:               wallet.id,
        userId:                 opts.userId,
        type:                   'credit',
        amount:                 opts.amount,
        balanceBefore,
        balanceAfter,
        source:                 opts.source,
        reference:              opts.reference     ?? null,
        description:            opts.description,
        conversionRateId:       opts.conversionRateId    ?? null,
        conversionRateSnapshot: opts.conversionRateSnapshot ?? null,
        fiatAmountKobo:         opts.fiatAmountKobo  ?? null,
        fiatCurrency:           opts.fiatCurrency    ?? null,
        metadata:               opts.metadata        ?? null,
      });
      await qr.manager.save(LedgerEntry, entry);

      // Update wallet balance
      wallet.balance = balanceAfter;
      await qr.manager.save(Wallet, wallet);

      await qr.commitTransaction();
      this.logger.log(
        `CREDIT ${opts.amount} WP → user ${opts.userId} | src=${opts.source} | ref=${opts.reference}`,
      );
      this.emitWalletAudit('credit', opts, wallet.id, balanceBefore, balanceAfter);
      return entry;
    } catch (err) {
      await qr.rollbackTransaction();
      throw err;
    } finally {
      await qr.release();
    }
  }

  // ─── Internal: atomic debit ───────────────────────────────────────────────────

  /**
   * Atomically debit WashPoints from a wallet.
   * Checks balance sufficiency inside the lock — no window for race conditions.
   */
  async debit(opts: DebitOptions): Promise<LedgerEntry> {
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();

    try {
      const wallet = await qr.manager.findOne(Wallet, {
        where: { userId: opts.userId },
        lock:  { mode: 'pessimistic_write' },
      });

      if (!wallet) {
        throw new NotFoundException(`Wallet not found for user ${opts.userId}`);
      }
      if (!wallet.isActive) {
        throw new BadRequestException('Wallet is inactive');
      }
      if (!Number.isInteger(opts.amount) || opts.amount <= 0) {
        throw new BadRequestException('Debit amount must be a positive integer');
      }
      if (wallet.balance < opts.amount) {
        throw new BadRequestException(
          `Insufficient balance. Available: ${wallet.balance} WP, required: ${opts.amount} WP`,
        );
      }

      const balanceBefore = wallet.balance;
      const balanceAfter  = balanceBefore - opts.amount;

      const entry = qr.manager.create(LedgerEntry, {
        walletId:     wallet.id,
        userId:       opts.userId,
        type:         'debit',
        amount:       opts.amount,
        balanceBefore,
        balanceAfter,
        source:       opts.source,
        reference:    opts.reference  ?? null,
        description:  opts.description,
        metadata:     opts.metadata   ?? null,
      });
      await qr.manager.save(LedgerEntry, entry);

      wallet.balance = balanceAfter;
      await qr.manager.save(Wallet, wallet);

      await qr.commitTransaction();
      this.logger.log(
        `DEBIT ${opts.amount} WP ← user ${opts.userId} | src=${opts.source} | ref=${opts.reference}`,
      );
      this.emitWalletAudit('debit', opts, wallet.id, balanceBefore, balanceAfter);
      return entry;
    } catch (err) {
      await qr.rollbackTransaction();
      throw err;
    } finally {
      await qr.release();
    }
  }

  // ─── Admin: manual credit / debit ────────────────────────────────────────────

  async adminCredit(targetUserId: string, dto: AdminCreditDto) {
    await this.getOrCreateWallet(targetUserId);

    const entry = await this.credit({
      userId:      targetUserId,
      amount:      dto.amount,
      source:      LedgerSource.ADMIN_CREDIT,
      description: dto.description,
    });

    return { data: entry, message: `${dto.amount} WP credited to user ${targetUserId}` };
  }

  async adminDebit(targetUserId: string, dto: AdminDebitDto) {
    const entry = await this.debit({
      userId:      targetUserId,
      amount:      dto.amount,
      source:      LedgerSource.ADMIN_DEBIT,
      description: dto.description,
    });

    return { data: entry, message: `${dto.amount} WP debited from user ${targetUserId}` };
  }

  // ─── Admin: view any user's wallet ───────────────────────────────────────────

  async getWalletByUserId(targetUserId: string) {
    const wallet = await this.walletRepo.findOne({ where: { userId: targetUserId } });
    if (!wallet) throw new NotFoundException('Wallet not found');

    return { data: wallet };
  }
}
