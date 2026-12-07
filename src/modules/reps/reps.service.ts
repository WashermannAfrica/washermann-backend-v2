import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import * as bcrypt from 'bcrypt';
import { Rep } from '../../database/entities/rep.entity';
import { RepPseudoWallet } from '../../database/entities/rep-pseudo-wallet.entity';
import { AreasService } from '../areas/areas.service';
import { RepPseudoLedgerEntry } from '../../database/entities/rep-pseudo-ledger-entry.entity';
import { User } from '../../database/entities/user.entity';
import { CreateRepDto } from './dto/create-rep.dto';
import { UpdateRepDto } from './dto/update-rep.dto';
import { RepStatus } from '../../common/enums/rep-status.enum';
import { Role } from '../../common/enums/roles.enum';
import { LedgerSource } from '../../common/enums/ledger-source.enum';
import { PlatformConfigService } from '../platform-config/platform-config.service';
import { UpdateRepBankDto } from './dto/update-rep-bank.dto';
import { UpdateRepLocationDto } from './dto/update-rep-location.dto';

@Injectable()
export class RepsService {
  constructor(
    @InjectRepository(Rep)
    private repRepository: Repository<Rep>,

    @InjectRepository(RepPseudoWallet)
    private walletRepository: Repository<RepPseudoWallet>,

    @InjectRepository(RepPseudoLedgerEntry)
    private ledgerRepository: Repository<RepPseudoLedgerEntry>,

    @InjectRepository(User)
    private userRepository: Repository<User>,

    private dataSource: DataSource,
    private areasService: AreasService,
    private platformConfigService: PlatformConfigService,
  ) {}

  // ─── Create rep (admin only) ──────────────────────────────────────────────────

  async create(dto: CreateRepDto, adminId: string) {
    await this.areasService.assertAreasExist(dto.areaIds ?? []);
    const existing = await this.userRepository.findOne({
      where: [{ email: dto.email.toLowerCase() }, { phone: dto.phone }],
    });
    if (existing) {
      throw new ConflictException('A user with this email or phone already exists');
    }

    return this.dataSource.transaction(async (manager) => {
      // Create user account with temp password
      const tempPassword = Math.random().toString(36).slice(-10);
      const passwordHash = await bcrypt.hash(tempPassword, 12);

      const user = manager.create(User, {
        fullName: dto.fullName.trim(),
        email: dto.email.toLowerCase().trim(),
        phone: dto.phone.trim(),
        passwordHash,
        roles: [Role.REP],
        emailVerified: false,
      });
      await manager.save(user);

      // Create rep record
      const rep = manager.create(Rep, {
        userId: user.id,
        areaIds: dto.areaIds ?? [],
        phone: dto.phone.trim(),
        contractUrl: dto.contractUrl ?? null,
        status: RepStatus.ACTIVE,
        isAvailable: false,
        assignmentPriority: dto.assignmentPriority ?? 100,
        rating: 0,
        ratingCount: 0,
        flaggedForReview: false,
        notes: dto.notes ?? null,
      });
      await manager.save(rep);

      // Create pseudo-wallet
      const wallet = manager.create(RepPseudoWallet, {
        repId: rep.id,
        balance: 0,
        totalEarned: 0,
        cycleStartedAt: new Date(),
      });
      await manager.save(wallet);

      return { rep, user: this.sanitizeUser(user) };
    });
  }

  /**
   * Ensure an EXISTING user has a field-rep profile (Rep row + pseudo-wallet).
   * Used when a sales-rep is upgraded to a wash-rep: previously the upgrade only
   * granted the REP role, leaving the user with no Rep row — invisible to the
   * assignment engine. Idempotent: returns the existing profile if one is present.
   * Starts with empty service areas; an admin assigns areas before they take jobs.
   */
  async ensureProfileForUser(
    userId: string,
    opts?: { phone?: string | null; areaName?: string | null },
  ): Promise<Rep> {
    const existing = await this.repRepository.findOne({ where: { userId } });
    if (existing) return existing;

    // Carry the applicant's stated area (free text) onto the profile if it matches
    // a real area; otherwise start empty for the admin to assign.
    const matchedArea = await this.areasService.findByName(opts?.areaName);
    const areaIds = matchedArea ? [matchedArea.id] : [];

    return this.dataSource.transaction(async (manager) => {
      const rep = manager.create(Rep, {
        userId,
        areaIds,
        phone: opts?.phone ?? null,
        contractUrl: null,
        status: RepStatus.ACTIVE,
        isAvailable: false,
        assignmentPriority: 100,
        rating: 0,
        ratingCount: 0,
        flaggedForReview: false,
        notes: 'Auto-created on sales-rep → wash-rep upgrade. Assign service areas to enable job assignment.',
      });
      await manager.save(rep);

      const wallet = manager.create(RepPseudoWallet, {
        repId: rep.id,
        balance: 0,
        totalEarned: 0,
        cycleStartedAt: new Date(),
      });
      await manager.save(wallet);

      return rep;
    });
  }

  // ─── List reps (admin) ────────────────────────────────────────────────────────

  async findAll(query: {
    page?: number;
    limit?: number;
    search?: string;
    status?: RepStatus;
    isAvailable?: boolean;
    flaggedForReview?: boolean;
    sortBy?: string;
    sortDir?: 'ASC' | 'DESC';
  }) {
    const page  = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));

    // Whitelist sortable columns — never interpolate a raw key into SQL.
    const SORTABLE: Record<string, string> = {
      createdAt: 'r.createdAt',
      joined: 'r.createdAt',
      name: 'u.fullName',
      status: 'r.status',
      rating: 'r.rating',
    };
    const qb = this.repRepository
      .createQueryBuilder('r')
      .leftJoin('r.user', 'u')
      .addSelect(['u.id', 'u.fullName', 'u.email', 'u.phone'])
      .skip((page - 1) * limit)
      .take(limit);

    if (query.sortBy && SORTABLE[query.sortBy]) {
      qb.orderBy(SORTABLE[query.sortBy], query.sortDir === 'ASC' ? 'ASC' : 'DESC');
    } else {
      qb.orderBy('r.assignmentPriority', 'ASC').addOrderBy('r.createdAt', 'DESC');
    }

    if (query.status)           qb.andWhere('r.status = :status', { status: query.status });
    if (query.isAvailable != null) qb.andWhere('r.isAvailable = :avail', { avail: query.isAvailable });
    if (query.flaggedForReview != null) qb.andWhere('r.flaggedForReview = :flag', { flag: query.flaggedForReview });
    if (query.search) {
      qb.andWhere(
        '(u.fullName ILIKE :q OR u.email ILIKE :q OR r.phone ILIKE :q)',
        { q: `%${query.search}%` },
      );
    }

    const [data, total] = await qb.getManyAndCount();
    return { data, meta: { total, page, limit, pages: Math.ceil(total / limit) } };
  }

  // ─── Get one ──────────────────────────────────────────────────────────────────

  async findOne(id: string) {
    const rep = await this.repRepository
      .createQueryBuilder('r')
      .leftJoin('r.user', 'u')
      .addSelect(['u.id', 'u.fullName', 'u.email', 'u.phone'])
      .where('r.id = :id', { id })
      .getOne();
    if (!rep) throw new NotFoundException('Rep not found');
    return rep;
  }

  async findByUserId(userId: string) {
    const rep = await this.repRepository.findOne({ where: { userId } });
    if (!rep) throw new NotFoundException('Rep profile not found');
    return rep;
  }

  // ─── Update ───────────────────────────────────────────────────────────────────

  async update(repId: string, dto: UpdateRepDto) {
    const rep = await this.repRepository.findOne({ where: { id: repId } });
    if (!rep) throw new NotFoundException('Rep not found');

    if (dto.areaIds           != null) { await this.areasService.assertAreasExist(dto.areaIds); rep.areaIds = dto.areaIds; }
    if (dto.phone             != null) rep.phone             = dto.phone.trim();
    if (dto.contractUrl       != null) rep.contractUrl       = dto.contractUrl;
    if (dto.status            != null) {
      rep.status = dto.status;
      if (dto.status !== RepStatus.ACTIVE) rep.isAvailable = false;
    }
    if (dto.assignmentPriority != null) rep.assignmentPriority = dto.assignmentPriority;
    if (dto.notes             != null) rep.notes             = dto.notes;

    return this.repRepository.save(rep);
  }

  // ─── Rep self-manages availability ───────────────────────────────────────────

  async setAvailability(repId: string, isAvailable: boolean) {
    const rep = await this.repRepository.findOne({ where: { id: repId } });
    if (!rep) throw new NotFoundException('Rep not found');
    if (rep.status !== RepStatus.ACTIVE) {
      throw new ForbiddenException('Only active reps can toggle availability');
    }
    rep.isAvailable = isAvailable;
    return this.repRepository.save(rep);
  }

  // ─── Admin: clear flag ────────────────────────────────────────────────────────

  async clearFlag(repId: string) {
    const rep = await this.repRepository.findOne({ where: { id: repId } });
    if (!rep) throw new NotFoundException('Rep not found');
    rep.flaggedForReview = false;
    rep.flaggedAt        = null;
    return this.repRepository.save(rep);
  }

  // ─── Pseudo-wallet (admin view only) ─────────────────────────────────────────

  async getWallet(repId: string) {
    const wallet = await this.walletRepository.findOne({ where: { repId } });
    if (!wallet) throw new NotFoundException('Rep wallet not found');
    return wallet;
  }

  /**
   * Wallet with Naira-first framing for the rep's app: reps think in ₦, so the
   * balance and lifetime earnings are returned in Naira alongside the WP, at the
   * global payout rate (reps have no per-rep rate sheet).
   */
  async getWalletView(repId: string) {
    const wallet = await this.getWallet(repId);
    const config = await this.platformConfigService.getConfig();
    const rate = config.payoutRateNairaPerWP;
    const toNaira = (wp: number) => Math.round(wp * rate * 100) / 100;
    return {
      ...wallet,
      payoutRateNairaPerWP: rate,
      balanceNaira: toNaira(wallet.balance),
      totalEarnedNaira: toNaira(wallet.totalEarned),
    };
  }

  // ─── Rep payout bank account (saved for prefill) ───────────────────────────────

  async getBank(repId: string) {
    const rep = await this.repRepository.findOne({ where: { id: repId } });
    if (!rep) throw new NotFoundException('Rep not found');
    return {
      bankCode: rep.bankCode,
      accountNumber: rep.accountNumber,
      accountName: rep.accountName,
    };
  }

  async updateBank(repId: string, dto: UpdateRepBankDto) {
    const rep = await this.repRepository.findOne({ where: { id: repId } });
    if (!rep) throw new NotFoundException('Rep not found');
    rep.bankCode = dto.bankCode.trim();
    rep.accountNumber = dto.accountNumber.trim();
    rep.accountName = dto.accountName.trim();
    await this.repRepository.save(rep);
    return this.getBank(repId);
  }

  // ─── Operating location (rep-set) ──────────────────────────────────────────────

  async getLocation(repId: string) {
    const rep = await this.repRepository.findOne({ where: { id: repId } });
    if (!rep) throw new NotFoundException('Rep not found');
    return {
      latitude: rep.latitude,
      longitude: rep.longitude,
      label: rep.locationLabel,
      updatedAt: rep.locationUpdatedAt,
    };
  }

  async updateLocation(repId: string, dto: UpdateRepLocationDto) {
    const rep = await this.repRepository.findOne({ where: { id: repId } });
    if (!rep) throw new NotFoundException('Rep not found');
    rep.latitude = dto.latitude;
    rep.longitude = dto.longitude;
    rep.locationLabel = dto.label?.trim() || null;
    rep.locationUpdatedAt = new Date();
    await this.repRepository.save(rep);
    return this.getLocation(repId);
  }

  async getLedger(repId: string, page = 1, limit = 20) {
    const [entries, total] = await this.ledgerRepository.findAndCount({
      where: { repId },
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { data: entries, meta: { total, page, limit, pages: Math.ceil(total / limit) } };
  }

  /**
   * Credit the rep commission wallet. Called on order completion for the
   * commission share (`REP_EARNING`) and transport (`REP_TRANSPORT`), and for
   * payout reversals (`PAYOUT_REVERSAL`).
   *
   * Atomic: the wallet row is locked (`pessimistic_write`) and the balance
   * update + immutable ledger insert commit together.
   *
   * Idempotent per order: when `meta.orderId` is given, a second credit for the
   * same `(orderId, source)` is skipped. This protects against duplicate order
   * completions / webhook retries double-paying the rep. Reversals and manual
   * credits (no orderId) are never skipped.
   *
   * `countAsEarning: false` restores a balance (e.g. a failed-payout reversal)
   * without inflating lifetime earnings.
   */
  async creditWallet(
    repId: string,
    amount: number,
    source: LedgerSource,
    description: string,
    meta?: { orderId?: string; reference?: string; countAsEarning?: boolean },
  ) {
    return this.dataSource.transaction(async (manager) => {
      const wallet = await manager.findOne(RepPseudoWallet, {
        where: { repId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) throw new NotFoundException('Rep wallet not found');
      if (wallet.status === 'frozen') {
        throw new ForbiddenException('Rep wallet is frozen');
      }

      // Idempotency guard: never credit the same order+source twice.
      if (meta?.orderId) {
        const existing = await manager.findOne(RepPseudoLedgerEntry, {
          where: { orderId: meta.orderId, source, type: 'credit' },
        });
        if (existing) return wallet;
      }

      const balanceBefore = wallet.balance;
      wallet.balance += amount;
      if (meta?.countAsEarning !== false) wallet.totalEarned += amount;
      await manager.save(wallet);

      await manager.save(
        manager.create(RepPseudoLedgerEntry, {
          walletId: wallet.id,
          repId,
          type: 'credit',
          amount,
          balanceBefore,
          balanceAfter: wallet.balance,
          source,
          orderId: meta?.orderId ?? null,
          reference: meta?.reference ?? null,
          description,
          metadata: null,
        }),
      );

      return wallet;
    });
  }

  /**
   * Debit the rep commission wallet (payouts). Atomic and overdraw-safe: the
   * wallet row is locked, the balance check and decrement commit with the
   * ledger insert so two concurrent payouts cannot both pass the check.
   */
  async debitWallet(
    repId: string,
    amount: number,
    source: LedgerSource,
    description: string,
    meta?: { reference?: string },
  ) {
    return this.dataSource.transaction(async (manager) => {
      const wallet = await manager.findOne(RepPseudoWallet, {
        where: { repId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) throw new NotFoundException('Rep wallet not found');
      if (wallet.status === 'frozen') {
        throw new ForbiddenException('Rep wallet is frozen');
      }
      if (wallet.balance < amount) {
        throw new BadRequestException('Insufficient balance');
      }

      const balanceBefore = wallet.balance;
      wallet.balance -= amount;
      await manager.save(wallet);

      await manager.save(
        manager.create(RepPseudoLedgerEntry, {
          walletId: wallet.id,
          repId,
          type: 'debit',
          amount,
          balanceBefore,
          balanceAfter: wallet.balance,
          source,
          orderId: null,
          reference: meta?.reference ?? null,
          description,
          metadata: null,
        }),
      );

      return wallet;
    });
  }

  /**
   * Calculate bonus for a rep given their average rating and cycle earnings.
   * Used by the bonus cycle job — does NOT credit the wallet; caller does that.
   */
  async calculateBonus(
    cycleWP: number,
    averageRating: number,
    bonusTiers: Array<{ minRating: number; maxRating: number; bonusPercent: number }>,
  ): Promise<number> {
    const tier = bonusTiers.find(
      (t) => averageRating >= t.minRating && averageRating <= t.maxRating,
    );
    if (!tier || tier.bonusPercent === 0) return 0;
    return Math.floor(cycleWP * (tier.bonusPercent / 100));
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  private sanitizeUser(user: User) {
    const { passwordHash, ...safe } = user as any;
    return safe;
  }
}
