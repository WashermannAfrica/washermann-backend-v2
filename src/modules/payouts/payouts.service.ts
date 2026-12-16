import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThanOrEqual, In, Repository } from 'typeorm';
import { PayoutRequest } from '../../database/entities/payout-request.entity';
import { RequestPayoutDto } from './dto/request-payout.dto';
import { PayoutStatus } from '../../common/enums/payout-status.enum';
import { LedgerSource } from '../../common/enums/ledger-source.enum';
import { VendorsService } from '../vendors/vendors.service';
import { RepsService } from '../reps/reps.service';
import { PlatformConfigService } from '../platform-config/platform-config.service';
import { PaystackService } from '../payments/paystack.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditService } from '../audit/audit.service';

@Injectable()
export class PayoutsService {
  private readonly logger = new Logger(PayoutsService.name);

  constructor(
    @InjectRepository(PayoutRequest)
    private payoutRepository: Repository<PayoutRequest>,

    private vendorsService: VendorsService,
    private repsService: RepsService,
    private platformConfigService: PlatformConfigService,
    private paystackService: PaystackService,
    private notificationsService: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  // ─── Vendor: request payout ───────────────────────────────────────────────────

  async requestPayout(vendorId: string, dto: RequestPayoutDto) {
    const wallet = await this.vendorsService.getWallet(vendorId);
    if (wallet.balance < dto.amountWP) {
      throw new BadRequestException(
        `Insufficient balance. Available: ${wallet.balance} WP, Requested: ${dto.amountWP} WP`,
      );
    }

    const config = await this.platformConfigService.getConfig();

    // Drift Option 2: burn at the SAME rate the vendor's earnings were minted at —
    // the WP/₦ snapshot locked on their active pricing sheet at approval. Falls
    // back to the global payout rate for vendors on pre-lock legacy sheets.
    const activePricing = await this.vendorsService.getActivePricing(vendorId);
    const lockedNairaPerWP =
      activePricing?.pointsPerUnitSnapshot && activePricing.pointsPerUnitSnapshot > 0
        ? Math.round((1 / activePricing.pointsPerUnitSnapshot) * 10000) / 10000
        : null;
    const effectiveRate = lockedNairaPerWP ?? config.payoutRateNairaPerWP;
    const nairaAmount = Math.round(dto.amountWP * effectiveRate * 100) / 100;

    const payout = this.payoutRepository.create({
      beneficiaryType:    'vendor',
      vendorId,
      amountWP:           dto.amountWP,
      nairaAmount,
      payoutRateSnapshot: effectiveRate,
      bankCode:           dto.bankCode,
      accountNumber:      dto.accountNumber,
      accountName:        dto.accountName,
      status:             PayoutStatus.PENDING,
    });
    const saved = await this.payoutRepository.save(payout);

    // Notify admin of new payout request
    const vendor = await this.vendorsService.findOne(vendorId);
    if (vendor) {
      this.notificationsService.notifyNewPayoutRequest({
        vendorId,
        vendorName:  vendor.businessName,
        amountWP:    dto.amountWP,
        nairaAmount,
        payoutId:    saved.id,
      });
    }

    return saved;
  }

  // ─── Rep: request payout ───────────────────────────────────────────────────────

  /**
   * A wash rep requests a withdrawal of their commission wallet to a bank
   * account. Reps convert WP to Naira at the global payout rate (no per-rep
   * rate sheet). Only one open request (PENDING or HELD) is allowed at a time so
   * a rep cannot queue requests that together exceed their balance.
   */
  async requestRepPayout(repId: string, dto: RequestPayoutDto) {
    const wallet = await this.repsService.getWallet(repId);
    if (wallet.status === 'frozen') {
      throw new BadRequestException('Your wallet is frozen. Please contact support.');
    }
    if (wallet.balance < dto.amountWP) {
      throw new BadRequestException(
        `Insufficient balance. Available: ${wallet.balance} WP, Requested: ${dto.amountWP} WP`,
      );
    }

    const openRequest = await this.payoutRepository.findOne({
      where: {
        repId,
        status: In([PayoutStatus.PENDING, PayoutStatus.PROCESSING, PayoutStatus.HELD]),
      },
    });
    if (openRequest) {
      throw new BadRequestException(
        'You already have a payout in progress. Please wait for it to be processed before requesting another.',
      );
    }

    const config = await this.platformConfigService.getConfig();
    const effectiveRate = config.payoutRateNairaPerWP;
    const nairaAmount = Math.round(dto.amountWP * effectiveRate * 100) / 100;

    const payout = this.payoutRepository.create({
      beneficiaryType:    'rep',
      repId,
      amountWP:           dto.amountWP,
      nairaAmount,
      payoutRateSnapshot: effectiveRate,
      bankCode:           dto.bankCode,
      accountNumber:      dto.accountNumber,
      accountName:        dto.accountName,
      status:             PayoutStatus.PENDING,
    });
    const saved = await this.payoutRepository.save(payout);

    const rep = await this.repsService.findOne(repId).catch(() => null);
    this.notificationsService.notifyNewRepPayoutRequest({
      repId,
      repName:     (rep as any)?.user?.fullName ?? 'Wash rep',
      amountWP:    dto.amountWP,
      nairaAmount,
      payoutId:    saved.id,
    });

    return saved;
  }

  // ─── Admin: approve payout ────────────────────────────────────────────────────

  async approvePayout(payoutId: string, adminId: string) {
    const payout = await this.payoutRepository.findOne({ where: { id: payoutId } });
    if (!payout) throw new NotFoundException('Payout request not found');
    if (payout.status !== PayoutStatus.PENDING) {
      throw new BadRequestException('Only pending payouts can be approved');
    }

    const isRep = payout.beneficiaryType === 'rep';

    // Move to PROCESSING and record approval
    payout.status      = PayoutStatus.PROCESSING;
    payout.approvedBy  = adminId;
    payout.approvedAt  = new Date();
    payout.processedAt = new Date();
    await this.payoutRepository.save(payout);

    // Debit the beneficiary wallet first (atomic commitment before hitting Paystack)
    if (isRep) {
      await this.repsService.debitWallet(
        payout.repId!,
        payout.amountWP,
        LedgerSource.REP_PAYOUT,
        `Payout approved: ${payout.id}`,
        { reference: payout.id },
      );
    } else {
      await this.vendorsService.debitWallet(
        payout.vendorId!,
        payout.amountWP,
        LedgerSource.VENDOR_PAYOUT,
        `Payout approved: ${payout.id}`,
        { reference: payout.id },
      );
    }

    try {
      // 1. Create a Paystack transfer recipient for this bank account
      const recipientCode = await this.paystackService.createTransferRecipient({
        name:          payout.accountName,
        accountNumber: payout.accountNumber,
        bankCode:      payout.bankCode,
      });

      // 2. Initiate the transfer
      const paystackRef = `wm-payout-${payout.id}`;
      const { transferCode, status } = await this.paystackService.initiateTransfer({
        amountNaira:   payout.nairaAmount,
        recipientCode,
        reason:        `Washermann ${isRep ? 'rep' : 'vendor'} payout: ${payout.id}`,
        reference:     paystackRef,
      });

      // 3. Record transfer details and mark completed
      //    Paystack transfers with OTP disabled complete immediately (status='success' or 'pending').
      //    A 'pending' status means it's queued — Paystack sends a transfer.success webhook.
      payout.paystackReference    = paystackRef;
      payout.paystackTransferCode = transferCode;
      payout.status               = status === 'success' ? PayoutStatus.COMPLETED : PayoutStatus.PROCESSING;
      if (status === 'success') payout.completedAt = new Date();

      this.logger.log(
        `Payout ${payout.id}: Paystack transfer initiated — code=${transferCode}, status=${status}`,
      );
    } catch (err) {
      // Transfer call failed — revert to FAILED so admin can retry
      this.logger.error(`Payout ${payout.id}: Paystack transfer failed — ${(err as Error).message}`);
      payout.status        = PayoutStatus.FAILED;
      payout.failureReason = (err as Error).message;
    }

    await this.payoutRepository.save(payout);

    const failed = payout.status === PayoutStatus.FAILED;

    // Failed transfer → automatically restore the beneficiary's balance (the
    // wallet was debited up front). Reversal does not count toward lifetime
    // earnings.
    if (failed) {
      try {
        if (isRep) {
          await this.repsService.creditWallet(
            payout.repId!,
            payout.amountWP,
            LedgerSource.PAYOUT_REVERSAL,
            `Payout failed — balance restored: ${payout.id}`,
            { reference: payout.id, countAsEarning: false },
          );
        } else {
          await this.vendorsService.creditWallet(
            payout.vendorId!,
            payout.amountWP,
            LedgerSource.PAYOUT_REVERSAL,
            `Payout failed — balance restored: ${payout.id}`,
            { reference: payout.id, nairaSnapshot: payout.nairaAmount, countAsEarning: false },
          );
        }
      } catch (recreditErr) {
        // Balance restoration MUST NOT be silently lost — flag loudly for manual fix.
        this.logger.error(
          `CRITICAL: payout ${payout.id} failed AND wallet re-credit failed (${(recreditErr as Error).message}). ` +
          `Manually credit ${isRep ? 'rep' : 'vendor'} ${isRep ? payout.repId : payout.vendorId} with ${payout.amountWP} WP.`,
        );
      }
    }

    // Fire payout notification to the beneficiary.
    if (failed) {
      if (isRep) {
        this.notificationsService.notifyRepPayoutFailed({
          repId:         payout.repId!,
          nairaAmount:   payout.nairaAmount,
          amountWP:      payout.amountWP,
          failureReason: payout.failureReason ?? 'Unknown error',
          payoutId:      payout.id,
        });
      } else {
        this.notificationsService.notifyPayoutFailed({
          vendorId:      payout.vendorId!,
          nairaAmount:   payout.nairaAmount,
          amountWP:      payout.amountWP,
          failureReason: payout.failureReason ?? 'Unknown error',
          payoutId:      payout.id,
        });
      }
    } else if (isRep) {
      this.notificationsService.notifyRepPayoutApproved({
        repId:         payout.repId!,
        nairaAmount:   payout.nairaAmount,
        amountWP:      payout.amountWP,
        accountName:   payout.accountName,
        accountNumber: payout.accountNumber,
        bankCode:      payout.bankCode,
        payoutId:      payout.id,
      });
    } else {
      this.notificationsService.notifyPayoutApproved({
        vendorId:      payout.vendorId!,
        nairaAmount:   payout.nairaAmount,
        amountWP:      payout.amountWP,
        accountName:   payout.accountName,
        accountNumber: payout.accountNumber,
        bankCode:      payout.bankCode,
        payoutId:      payout.id,
      });
    }

    // Rich money audit: the admin approved (and Paystack settled/failed) a cash
    // payout. Actor = the approving admin.
    const who = isRep ? 'rep' : 'vendor';
    void this.audit.recordWithActor(adminId, {
      app: 'admin',
      category: 'payout',
      action: failed ? `payout.${who}.failed` : `payout.${who}.approved`,
      description: failed
        ? `${isRep ? 'Rep' : 'Vendor'} payout of ₦${Number(payout.nairaAmount).toLocaleString()} (${Number(payout.amountWP).toLocaleString()} WP) FAILED — ${payout.failureReason ?? 'transfer error'} (payout ${payout.id})`
        : `Approved ${who} payout of ₦${Number(payout.nairaAmount).toLocaleString()} (${Number(payout.amountWP).toLocaleString()} WP) to ${payout.accountName} · ${payout.accountNumber} — status ${payout.status}`,
      targetType: 'payout',
      targetId: payout.id,
      targetLabel: `₦${Number(payout.nairaAmount).toLocaleString()} → ${payout.accountName}`,
      success: !failed,
      metadata: {
        beneficiaryType: payout.beneficiaryType,
        vendorId: payout.vendorId,
        repId: payout.repId,
        nairaAmount: Number(payout.nairaAmount),
        amountWP: Number(payout.amountWP),
        status: payout.status,
        bankCode: payout.bankCode,
        accountNumber: payout.accountNumber,
        paystackReference: payout.paystackReference ?? null,
        failureReason: payout.failureReason ?? null,
      },
    });

    return payout;
  }

  // ─── Admin: withhold a payout for investigation (WS4 1.10) ─────────────────────

  /** Add N business days (skips Sat/Sun) to a date. */
  private addBusinessDays(from: Date, days: number): Date {
    const d = new Date(from);
    let added = 0;
    while (added < days) {
      d.setDate(d.getDate() + 1);
      const day = d.getDay();
      if (day !== 0 && day !== 6) added++;
    }
    return d;
  }

  /**
   * Withhold a PENDING payout while a claim is investigated. Records the reason and
   * an auto-release date `payoutWithholdingDays` business days out; the vendor is
   * notified. If not substantiated (i.e. not rejected/reversed) by then, the daily
   * cron releases it back to PENDING for normal processing.
   */
  async holdPayout(payoutId: string, adminId: string, reason: string) {
    const payout = await this.payoutRepository.findOne({ where: { id: payoutId } });
    if (!payout) throw new NotFoundException('Payout request not found');
    if (payout.status !== PayoutStatus.PENDING) {
      throw new BadRequestException('Only pending payouts can be withheld');
    }
    if (!reason?.trim()) throw new BadRequestException('A reason is required to withhold a payout');

    const config = await this.platformConfigService.getConfig();
    const now = new Date();
    payout.status        = PayoutStatus.HELD;
    payout.heldReason    = reason.trim().slice(0, 1000);
    payout.heldAt        = now;
    payout.heldBy        = adminId;
    payout.autoReleaseAt = this.addBusinessDays(now, config.payoutWithholdingDays ?? 10);
    await this.payoutRepository.save(payout);

    const isRep = payout.beneficiaryType === 'rep';
    if (isRep) {
      this.notificationsService.notifyRepPayoutHeld({
        repId:         payout.repId!,
        nairaAmount:   payout.nairaAmount,
        amountWP:      payout.amountWP,
        reason:        payout.heldReason,
        autoReleaseAt: payout.autoReleaseAt,
        payoutId:      payout.id,
      });
    } else {
      this.notificationsService.notifyVendorPayoutHeld({
        vendorId:      payout.vendorId!,
        nairaAmount:   payout.nairaAmount,
        amountWP:      payout.amountWP,
        reason:        payout.heldReason,
        autoReleaseAt: payout.autoReleaseAt,
        payoutId:      payout.id,
      });
    }

    void this.audit.recordWithActor(adminId, {
      app: 'admin',
      category: 'payout',
      action: `payout.${isRep ? 'rep' : 'vendor'}.held`,
      description: `Withheld ${isRep ? 'rep' : 'vendor'} payout of ₦${Number(payout.nairaAmount).toLocaleString()} (${Number(payout.amountWP).toLocaleString()} WP) for investigation — "${payout.heldReason}" (auto-releases ${payout.autoReleaseAt.toISOString().slice(0, 10)}; payout ${payout.id})`,
      targetType: 'payout',
      targetId: payout.id,
      targetLabel: `₦${Number(payout.nairaAmount).toLocaleString()} → ${payout.accountName}`,
      success: true,
      metadata: {
        beneficiaryType: payout.beneficiaryType,
        vendorId: payout.vendorId,
        repId: payout.repId,
        reason: payout.heldReason,
        autoReleaseAt: payout.autoReleaseAt,
      },
    });

    return payout;
  }

  /**
   * Release a held payout back to PENDING — either manually (admin found no issue)
   * or automatically by the cron when the window lapses without substantiation.
   */
  async releasePayout(payoutId: string, actorId: string | null, mode: 'manual' | 'auto' = 'manual') {
    const payout = await this.payoutRepository.findOne({ where: { id: payoutId } });
    if (!payout) throw new NotFoundException('Payout request not found');
    if (payout.status !== PayoutStatus.HELD) {
      throw new BadRequestException('Only withheld payouts can be released');
    }

    payout.status        = PayoutStatus.PENDING;
    payout.heldReason    = null;
    payout.heldAt        = null;
    payout.heldBy        = null;
    payout.autoReleaseAt = null;
    await this.payoutRepository.save(payout);

    const isRep = payout.beneficiaryType === 'rep';
    if (isRep) {
      this.notificationsService.notifyRepPayoutReleased({
        repId:       payout.repId!,
        nairaAmount: payout.nairaAmount,
        amountWP:    payout.amountWP,
        payoutId:    payout.id,
        auto:        mode === 'auto',
      });
    } else {
      this.notificationsService.notifyVendorPayoutReleased({
        vendorId:    payout.vendorId!,
        nairaAmount: payout.nairaAmount,
        amountWP:    payout.amountWP,
        payoutId:    payout.id,
        auto:        mode === 'auto',
      });
    }

    void this.audit.recordWithActor(actorId, {
      app: mode === 'auto' ? 'system' : 'admin',
      category: 'payout',
      action: `payout.${isRep ? 'rep' : 'vendor'}.released`,
      description: `${mode === 'auto' ? 'Auto-released' : 'Released'} withheld ${isRep ? 'rep' : 'vendor'} payout of ₦${Number(payout.nairaAmount).toLocaleString()} (${Number(payout.amountWP).toLocaleString()} WP) back to pending (payout ${payout.id})`,
      targetType: 'payout',
      targetId: payout.id,
      targetLabel: `₦${Number(payout.nairaAmount).toLocaleString()} → ${payout.accountName}`,
      success: true,
      metadata: { beneficiaryType: payout.beneficiaryType, vendorId: payout.vendorId, repId: payout.repId, mode },
    });

    return payout;
  }

  /** Cron helper: release all held payouts whose window has lapsed. */
  async autoReleaseExpiredHolds(): Promise<number> {
    const now = new Date();
    const due = await this.payoutRepository.find({
      where: { status: PayoutStatus.HELD, autoReleaseAt: LessThanOrEqual(now) },
    });
    let released = 0;
    for (const p of due) {
      try {
        await this.releasePayout(p.id, null, 'auto');
        released++;
      } catch (err) {
        this.logger.error(`Auto-release hold failed for payout ${p.id}: ${(err as Error).message}`);
      }
    }
    return released;
  }

  // ─── Admin: list payouts ──────────────────────────────────────────────────────

  async findAll(query: {
    page?: number;
    limit?: number;
    vendorId?: string;
    repId?: string;
    beneficiaryType?: 'vendor' | 'rep';
    status?: PayoutStatus;
  }) {
    const page  = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));

    const qb = this.payoutRepository
      .createQueryBuilder('p')
      .leftJoin('p.vendor', 'vendor')
      .leftJoin('vendor.user', 'vendorUser')
      .leftJoin('p.rep', 'rep')
      .leftJoin('rep.user', 'repUser')
      .addSelect([
        'vendor.id',
        'vendor.businessName',
        'vendorUser.fullName',
        'rep.id',
        'repUser.fullName',
      ])
      .orderBy('p.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    if (query.vendorId)        qb.andWhere('p.vendorId = :v', { v: query.vendorId });
    if (query.repId)           qb.andWhere('p.repId = :r', { r: query.repId });
    if (query.beneficiaryType) qb.andWhere('p.beneficiaryType = :bt', { bt: query.beneficiaryType });
    if (query.status)          qb.andWhere('p.status = :s', { s: query.status });

    const [rows, total] = await qb.getManyAndCount();

    // Attach a display name for the admin queue without changing the stored
    // columns the mobile apps parse. Vendors prefer their business name; reps
    // (and vendors without one) fall back to the linked user's full name.
    const data = rows.map((p) => ({
      ...p,
      beneficiaryName:
        p.beneficiaryType === 'rep'
          ? p.rep?.user?.fullName ?? null
          : p.vendor?.businessName ?? p.vendor?.user?.fullName ?? null,
    }));

    return { data, meta: { total, page, limit, pages: Math.ceil(total / limit) } };
  }

  // ─── Vendor: own payout history ───────────────────────────────────────────────

  async getVendorPayouts(vendorId: string, page = 1, limit = 20) {
    return this.findAll({ page, limit, vendorId });
  }

  // ─── Rep: own payout history ───────────────────────────────────────────────────

  async getRepPayouts(repId: string, page = 1, limit = 20) {
    return this.findAll({ page, limit, repId });
  }
}
