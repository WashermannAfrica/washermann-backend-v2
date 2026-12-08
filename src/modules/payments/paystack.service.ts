import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import axios from 'axios';
import { createHmac, timingSafeEqual } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { PaystackTransaction } from '../../database/entities/paystack-transaction.entity';
import { TransactionStatus } from '../../common/enums/transaction-status.enum';
import { LedgerSource } from '../../common/enums/ledger-source.enum';
import { WalletsService } from '../wallets/wallets.service';
import { CompanyWalletService } from '../companies/company-wallet.service';
import { CompanyLedgerSource } from '../../database/entities/company-ledger-entry.entity';
import { ConversionRateService } from './conversion-rate.service';
import { VaultsService } from '../vaults/vaults.service';
import { InitiateTopupDto } from './dto';
import { OrderFundingService } from '../orders/order-funding.service';

@Injectable()
export class PaystackService {
  private readonly logger = new Logger(PaystackService.name);

  constructor(
    @InjectRepository(PaystackTransaction)
    private txRepo: Repository<PaystackTransaction>,
    @InjectDataSource()
    private dataSource: DataSource,
    @Inject(forwardRef(() => WalletsService))
    private walletsService: WalletsService,
    @Inject(forwardRef(() => VaultsService))
    private vaultsService: VaultsService,
    @Inject(forwardRef(() => CompanyWalletService))
    private companyWalletService: CompanyWalletService,
    @Inject(forwardRef(() => OrderFundingService))
    private orderFundingService: OrderFundingService,
    private conversionRateService: ConversionRateService,
    private configService: ConfigService,
  ) {}

  // ─── Initiate order funding (per-order pay / sponsor link) ─────────────────────

  /**
   * Create a pending Paystack transaction that funds a specific order. The WP land
   * in the ORDER OWNER's wallet on success (see settleFundedTransaction), so `userId`
   * is always the customer — a sponsor's email is only for their Paystack receipt.
   * Rate + amount are taken from the funding link's snapshot (frozen at link creation).
   */
  async initiateOrderFunding(params: {
    orderId: string;
    customerId: string;
    fundingLinkId: string;
    amountKobo: number;
    conversionRateId: string | null;
    conversionRateSnapshot: number | null;
    vaultId: string | null;
    payerEmail: string;
    sponsorName?: string | null;
    // Server-built URL to return the payer to after checkout (e.g. the funding
    // link's own page, which shows the settled/escrow state).
    callbackUrl?: string;
  }): Promise<{ reference: string; authorizationUrl: string; accessCode: string }> {
    const minKobo = this.configService.get<number>('paystack.minTopupKobo') ?? 10_000;
    if (params.amountKobo < minKobo) {
      throw new BadRequestException(`Minimum payment is ₦${minKobo / 100}.`);
    }

    const reference = `wmf_${uuidv4().replace(/-/g, '')}`;
    const tx = this.txRepo.create({
      userId:                 params.customerId,
      reference,
      amountKobo:             params.amountKobo,
      currency:               'NGN',
      conversionRateId:       params.conversionRateId,
      conversionRateSnapshot: params.conversionRateSnapshot,
      vaultId:                params.vaultId,
      washPointsCredited:     null,
      status:                 TransactionStatus.PENDING,
      metadata: {
        purpose:       'order_funding',
        orderId:       params.orderId,
        fundingLinkId: params.fundingLinkId,
        sponsorName:   params.sponsorName ?? null,
        initiatedAt:   new Date().toISOString(),
      },
    });
    await this.txRepo.save(tx);

    const { authorizationUrl, accessCode } = await this.paystackInitialize({
      email:     params.payerEmail,
      amount:    params.amountKobo,
      reference,
      currency:  'NGN',
      metadata:  { purpose: 'order_funding', orderId: params.orderId, fundingLinkId: params.fundingLinkId },
      callbackUrl: params.callbackUrl,
    });

    this.logger.log(`Order funding initiated: ref=${reference} | order=${params.orderId} | ₦${params.amountKobo / 100}`);
    return { reference, authorizationUrl, accessCode };
  }

  /**
   * If a transaction funded an order, confirm the order now that WP have landed.
   * Runs after the wallet credit, outside its DB transaction — a failure here leaves
   * the customer holding the topped-up WP (never lost) and is logged for follow-up.
   */
  private async settleOrderFundingIfAny(tx: PaystackTransaction): Promise<void> {
    const meta = tx.metadata;
    if (!meta || meta.purpose !== 'order_funding') return;
    const orderId = meta.orderId as string | undefined;
    const fundingLinkId = meta.fundingLinkId as string | undefined;
    if (!orderId) return;
    try {
      await this.orderFundingService.settleFundedTransaction(
        fundingLinkId ?? null,
        orderId,
        tx.userId,
        tx.reference,
      );
    } catch (err) {
      this.logger.error(
        `Order-funding settlement failed for ref ${tx.reference} (order ${orderId}): ${(err as Error).message}`,
      );
    }
  }

  // ─── Initiate user top-up ─────────────────────────────────────────────────────

  /**
   * Creates a pending PaystackTransaction using the active vault's rate snapshot.
   * The vault rate is locked at initiation time to prevent exploitation.
   */
  async initiateTopup(
    userId: string,
    userEmail: string,
    dto: InitiateTopupDto,
  ) {
    const currency = (dto.currency ?? 'NGN').toUpperCase();
    const amountKobo = dto.amountNaira * 100;

    const minKobo = this.configService.get<number>('paystack.minTopupKobo') ?? 10_000;
    const maxKobo = this.configService.get<number>('paystack.maxTopupKobo') ?? 50_000_000;

    if (amountKobo < minKobo) {
      throw new BadRequestException(
        `Minimum top-up is ₦${minKobo / 100}. You submitted ₦${dto.amountNaira}.`,
      );
    }
    if (amountKobo > maxKobo) {
      throw new BadRequestException(
        `Maximum top-up is ₦${maxKobo / 100}. You submitted ₦${dto.amountNaira}.`,
      );
    }

    // Use the vault's locked rate — vault is the source of truth
    const vault = await this.vaultsService.getActiveDefaultVault();
    const washPoints = this.conversionRateService.koboToWashPoints(
      amountKobo,
      { pointsPerUnit: vault.conversionRateSnapshot! } as any,
    );

    // Ensure wallet exists before accepting payment
    await this.walletsService.getOrCreateWallet(userId);

    const reference = `wm_${uuidv4().replace(/-/g, '')}`;

    const tx = this.txRepo.create({
      userId,
      reference,
      amountKobo,
      currency,
      conversionRateId: vault.conversionRateId,
      conversionRateSnapshot: vault.conversionRateSnapshot,
      vaultId: vault.id,
      washPointsCredited: null,
      status: TransactionStatus.PENDING,
      metadata: {
        washPointsPreview: washPoints,
        initiatedAt: new Date().toISOString(),
      },
    });
    await this.txRepo.save(tx);

    const { authorizationUrl, accessCode } = await this.paystackInitialize({
      email: userEmail,
      amount: amountKobo,
      reference,
      currency,
      metadata: {
        userId,
        washPoints,
        conversionRate: vault.conversionRateSnapshot,
      },
    });

    this.logger.log(
      `Top-up initiated: ref=${reference} | ₦${dto.amountNaira} | ${washPoints} WP preview | vault=${vault.id}`,
    );

    return {
      data: {
        reference,
        authorizationUrl,
        accessCode,
        amountNaira: dto.amountNaira,
        currency,
        washPointsPreview: washPoints,
        conversionRate: vault.conversionRateSnapshot,
      },
    };
  }

  // ─── Initiate company top-up ──────────────────────────────────────────────────

  async initiateCompanyTopup(
    companyId: string,
    userId: string,
    userEmail: string,
    dto: InitiateTopupDto,
  ) {
    const currency = (dto.currency ?? 'NGN').toUpperCase();
    const amountKobo = dto.amountNaira * 100;

    const minKobo = this.configService.get<number>('paystack.minTopupKobo') ?? 10_000;
    const maxKobo = this.configService.get<number>('paystack.maxTopupKobo') ?? 50_000_000;

    if (amountKobo < minKobo) {
      throw new BadRequestException(
        `Minimum top-up is ₦${minKobo / 100}. You submitted ₦${dto.amountNaira}.`,
      );
    }
    if (amountKobo > maxKobo) {
      throw new BadRequestException(
        `Maximum top-up is ₦${maxKobo / 100}. You submitted ₦${dto.amountNaira}.`,
      );
    }

    const vault = await this.vaultsService.getActiveDefaultVault();
    const washPoints = this.conversionRateService.koboToWashPoints(
      amountKobo,
      { pointsPerUnit: vault.conversionRateSnapshot! } as any,
    );

    // Ensure company wallet exists
    await this.companyWalletService.getOrCreateWallet(companyId);

    const reference = `wmc_${uuidv4().replace(/-/g, '')}`;

    const tx = this.txRepo.create({
      userId,
      reference,
      amountKobo,
      currency,
      conversionRateId: vault.conversionRateId,
      conversionRateSnapshot: vault.conversionRateSnapshot,
      vaultId: vault.id,
      companyId,
      washPointsCredited: null,
      status: TransactionStatus.PENDING,
      metadata: {
        washPointsPreview: washPoints,
        initiatedAt: new Date().toISOString(),
        companyId,
      },
    });
    await this.txRepo.save(tx);

    const { authorizationUrl, accessCode } = await this.paystackInitialize({
      email: userEmail,
      amount: amountKobo,
      reference,
      currency,
      metadata: {
        userId,
        companyId,
        washPoints,
        conversionRate: vault.conversionRateSnapshot,
      },
    });

    this.logger.log(
      `Company top-up initiated: ref=${reference} | ₦${dto.amountNaira} | ${washPoints} WP preview | company=${companyId} | vault=${vault.id}`,
    );

    return {
      data: {
        reference,
        authorizationUrl,
        accessCode,
        amountNaira: dto.amountNaira,
        currency,
        washPointsPreview: washPoints,
        conversionRate: vault.conversionRateSnapshot,
        companyId,
      },
    };
  }

  // ─── Verify (mobile fallback) ─────────────────────────────────────────────────

  async verifyTopup(userId: string, reference: string) {
    const tx = await this.txRepo.findOne({
      where: { reference, userId },
    });
    if (!tx) {
      throw new BadRequestException('Transaction not found');
    }

    if (tx.status !== TransactionStatus.PENDING) {
      return { data: this.sanitizeTx(tx) };
    }

    const paystackData = await this.paystackVerify(reference);

    if (paystackData.status === 'success') {
      const claimed = await this.claimPendingTransaction(reference, paystackData);
      if (claimed) await this.applyChargeEffects(claimed, reference);
      const updated = await this.txRepo.findOne({ where: { reference } });
      return { data: this.sanitizeTx(updated!) };
    }

    if (
      paystackData.status === 'failed' ||
      paystackData.status === 'abandoned'
    ) {
      tx.status = TransactionStatus.FAILED;
      tx.webhookData = paystackData;
      await this.txRepo.save(tx);
    }

    return { data: this.sanitizeTx(tx) };
  }

  // ─── Verify (order-funding fallback) ──────────────────────────────────────────

  /**
   * Confirm an order-funding payment via Paystack when the webhook is delayed or
   * missed. Called from the public funding-link route, so the reference is bound to
   * the link's id to stop a valid link token confirming an unrelated transaction.
   * Settlement goes through the same claim gate as the webhook, so it is safe to
   * call alongside (or instead of) a webhook delivery.
   */
  async verifyOrderFunding(fundingLinkId: string, reference: string) {
    const tx = await this.txRepo.findOne({ where: { reference } });
    if (!tx) {
      throw new BadRequestException('Transaction not found');
    }
    if ((tx.metadata?.fundingLinkId ?? null) !== fundingLinkId) {
      throw new BadRequestException(
        'Transaction does not belong to this funding link',
      );
    }

    if (tx.status !== TransactionStatus.PENDING) {
      return this.sanitizeTx(tx);
    }

    const paystackData = await this.paystackVerify(reference);

    if (paystackData.status === 'success') {
      const claimed = await this.claimPendingTransaction(reference, paystackData);
      if (claimed) await this.applyChargeEffects(claimed, reference);
      const updated = await this.txRepo.findOne({ where: { reference } });
      return this.sanitizeTx(updated!);
    }

    if (
      paystackData.status === 'failed' ||
      paystackData.status === 'abandoned'
    ) {
      tx.status = TransactionStatus.FAILED;
      tx.webhookData = paystackData;
      await this.txRepo.save(tx);
    }

    return this.sanitizeTx(tx);
  }

  // ─── Webhook processor ───────────────────────────────────────────────────────

  async handleWebhook(rawBody: Buffer, signature: string): Promise<void> {
    this.verifyPaystackSignature(rawBody, signature);

    const payload = JSON.parse(rawBody.toString('utf-8'));
    const event = payload?.event as string;

    this.logger.log(`Paystack webhook received: ${event}`);

    switch (event) {
      case 'charge.success':
        await this.onChargeSuccess(payload.data);
        break;
      case 'charge.failed':
        await this.onChargeFailed(payload.data);
        break;
      default:
        this.logger.log(`Unhandled Paystack event: ${event}`);
    }
  }

  // ─── Private: webhook event handlers ─────────────────────────────────────────

  private async onChargeSuccess(data: Record<string, unknown>): Promise<void> {
    const reference = data.reference as string;
    if (!reference) return;

    // Phase 1 — claim the transaction. Phase 2 — apply its effects. The claim is
    // the single gate: a webhook redelivery (or a verify fallback racing it) that
    // arrives second gets null here and does nothing.
    const tx = await this.claimPendingTransaction(reference, data);
    if (!tx) return;

    await this.applyChargeEffects(tx, reference);
  }

  /**
   * Atomically claim a PENDING transaction, flipping it PENDING → SUCCESS under a
   * pessimistic row lock. Returns the claimed row to the FIRST caller only; any
   * concurrent or later caller (webhook redelivery, verify fallback) gets null
   * because the status is no longer PENDING. This is the one place that decides
   * who runs applyChargeEffects, so the credit/vault/settle effects run exactly once.
   */
  private async claimPendingTransaction(
    reference: string,
    settleData: Record<string, unknown>,
  ): Promise<PaystackTransaction | null> {
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();

    try {
      const tx = await qr.manager.findOne(PaystackTransaction, {
        where: { reference },
        lock: { mode: 'pessimistic_write' },
      });

      if (!tx) {
        this.logger.warn(`claim: unknown reference ${reference}`);
        await qr.commitTransaction();
        return null;
      }

      if (tx.status !== TransactionStatus.PENDING) {
        this.logger.log(
          `claim: ref ${reference} already handled (status=${tx.status})`,
        );
        await qr.commitTransaction();
        return null;
      }

      tx.status = TransactionStatus.SUCCESS;
      tx.channel = (settleData.channel as string) ?? null;
      tx.paystackReference = (settleData.id as string)?.toString() ?? null;
      tx.webhookData = settleData;
      await qr.manager.save(PaystackTransaction, tx);

      await qr.commitTransaction();
      return tx;
    } catch (err) {
      // Only roll back while the transaction is still open. After a successful
      // commit it is NOT — calling rollback here would itself throw ("Transaction
      // is not started yet...") and mask the real error. Guard against that.
      if (qr.isTransactionActive) await qr.rollbackTransaction();
      this.logger.error(
        `claim: failed to claim ref ${reference}: ${(err as Error).message}`,
      );
      throw err;
    } finally {
      await qr.release();
    }
  }

  /**
   * Credit the WashPoints a successful charge bought, debit the funding vault, and
   * settle any order the charge funded. Shared by the webhook (onChargeSuccess) and
   * the mobile verify fallback (processSuccessfulPayment) so both behave identically.
   *
   * The transaction row is already marked SUCCESS by the caller, so this is not
   * retried by a webhook redelivery; a failure here is logged and rethrown for
   * follow-up/reconciliation rather than silently stranding the payment.
   */
  private async applyChargeEffects(
    tx: PaystackTransaction,
    reference: string,
  ): Promise<void> {
    // WP from the frozen rate snapshot. walletsService.credit rejects a non-positive
    // amount, so a null/zero snapshot surfaces as a clear error instead of a 0 credit.
    const washPoints = this.conversionRateService.koboToWashPoints(
      tx.amountKobo,
      { pointsPerUnit: tx.conversionRateSnapshot! } as any,
    );

    if (tx.companyId) {
      // Ensure the company wallet exists before crediting.
      await this.companyWalletService.getOrCreateWallet(tx.companyId);
      await this.companyWalletService.credit({
        companyId: tx.companyId,
        amount: washPoints,
        source: CompanyLedgerSource.TOPUP,
        fiatAmountKobo: tx.amountKobo,
        description: `Company WP purchase: ₦${tx.amountKobo / 100} → ${washPoints} WP`,
        metadata: { paystackReference: tx.paystackReference, reference: tx.reference },
      });
    } else {
      // Order-funding payers (and guests) may never have had a wallet created —
      // unlike top-up, which ensures one at initiation. Guarantee it here, or the
      // credit throws "Wallet not found" and the order never settles.
      await this.walletsService.getOrCreateWallet(tx.userId);
      await this.walletsService.credit({
        userId: tx.userId,
        amount: washPoints,
        source: LedgerSource.TOPUP,
        reference: tx.reference,
        description: `Top-up: ₦${tx.amountKobo / 100} → ${washPoints} WP`,
        conversionRateId: tx.conversionRateId,
        conversionRateSnapshot: tx.conversionRateSnapshot,
        fiatAmountKobo: tx.amountKobo,
        fiatCurrency: tx.currency,
        metadata: { paystackReference: tx.paystackReference },
        // Keyed on tx.reference — a replay of this settlement returns the existing
        // credit instead of crediting the wallet twice.
        idempotent: true,
      });
    }

    // Debit vault if vaultId present
    if (tx.vaultId) {
      await this.vaultsService.debitVault(tx.vaultId, washPoints);
    }

    await this.txRepo.update(tx.id, { washPointsCredited: washPoints });

    // If this payment funds an order, confirm that order now.
    await this.settleOrderFundingIfAny(tx);

    this.logger.log(
      `charge.success processed: ref=${reference} | ${washPoints} WP | user=${tx.userId} | company=${tx.companyId ?? 'n/a'} | vault=${tx.vaultId ?? 'n/a'}`,
    );
  }

  private async onChargeFailed(data: Record<string, unknown>): Promise<void> {
    const reference = data.reference as string;
    if (!reference) return;

    const tx = await this.txRepo.findOne({ where: { reference } });
    if (!tx || tx.status !== TransactionStatus.PENDING) return;

    tx.status = TransactionStatus.FAILED;
    tx.webhookData = data;
    await this.txRepo.save(tx);

    this.logger.warn(`charge.failed for ref=${reference} | user=${tx.userId}`);
  }

  // ─── Private: Paystack API calls ──────────────────────────────────────────────

  // ─── Bank list (for payout account entry) ─────────────────────────────────────

  private banksCache: { at: number; banks: Array<{ name: string; code: string }> } | null = null;
  private static readonly BANKS_TTL_MS = 24 * 60 * 60 * 1000; // banks rarely change

  /** Nigerian bank list from Paystack, cached 24h. Used to populate payout bank pickers. */
  async listBanks(): Promise<Array<{ name: string; code: string }>> {
    if (this.banksCache && Date.now() - this.banksCache.at < PaystackService.BANKS_TTL_MS) {
      return this.banksCache.banks;
    }
    const secretKey = this.configService.get<string>('paystack.secretKey');
    const baseUrl = this.configService.get<string>('paystack.baseUrl');
    try {
      const res = await axios.get(`${baseUrl}/bank?country=nigeria&currency=NGN`, {
        headers: { Authorization: `Bearer ${secretKey}` },
        timeout: 10_000,
      });
      const banks: Array<{ name: string; code: string }> = (res.data?.data ?? [])
        .map((b: { name: string; code: string }) => ({ name: b.name, code: b.code }))
        .sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name));
      this.banksCache = { at: Date.now(), banks };
      return banks;
    } catch (err: any) {
      const message = err?.response?.data?.message ?? err?.message ?? 'Paystack error';
      this.logger.error(`Paystack bank list failed: ${message}`);
      // Serve a stale cache if we have one, rather than breaking the payout form.
      if (this.banksCache) return this.banksCache.banks;
      throw new BadRequestException(`Could not load bank list: ${message}`);
    }
  }

  private async paystackInitialize(params: {
    email: string;
    amount: number;
    reference: string;
    currency: string;
    metadata: Record<string, unknown>;
    // Where Paystack redirects the payer once checkout finishes. Always derived
    // server-side from configured bases (never from client input), so it cannot
    // be abused as an open redirect. Omitted → Paystack falls back to the
    // dashboard-configured callback URL (or its own success page).
    callbackUrl?: string;
  }): Promise<{ authorizationUrl: string; accessCode: string }> {
    const secretKey = this.configService.get<string>('paystack.secretKey');
    const baseUrl = this.configService.get<string>('paystack.baseUrl');

    try {
      const res = await axios.post(
        `${baseUrl}/transaction/initialize`,
        {
          email: params.email,
          amount: params.amount,
          reference: params.reference,
          currency: params.currency,
          metadata: params.metadata,
          ...(params.callbackUrl ? { callback_url: params.callbackUrl } : {}),
        },
        {
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 10_000,
        },
      );

      const { authorization_url, access_code } = res.data.data;
      return { authorizationUrl: authorization_url, accessCode: access_code };
    } catch (err: any) {
      const message =
        err?.response?.data?.message ?? err?.message ?? 'Paystack error';
      this.logger.error(`Paystack initialize failed: ${message}`);
      throw new BadRequestException(`Payment gateway error: ${message}`);
    }
  }

  private async paystackVerify(
    reference: string,
  ): Promise<Record<string, unknown>> {
    const secretKey = this.configService.get<string>('paystack.secretKey');
    const baseUrl = this.configService.get<string>('paystack.baseUrl');

    try {
      const res = await axios.get(
        `${baseUrl}/transaction/verify/${encodeURIComponent(reference)}`,
        {
          headers: { Authorization: `Bearer ${secretKey}` },
          timeout: 10_000,
        },
      );
      return res.data.data;
    } catch (err: any) {
      const message =
        err?.response?.data?.message ?? err?.message ?? 'Paystack error';
      this.logger.error(`Paystack verify failed: ${message}`);
      throw new BadRequestException(`Payment gateway error: ${message}`);
    }
  }

  // ─── Private: webhook signature ──────────────────────────────────────────────

  private verifyPaystackSignature(rawBody: Buffer, signature: string): void {
    const secret = this.configService.get<string>('paystack.webhookSecret');

    if (!secret) {
      this.logger.warn(
        'PAYSTACK_WEBHOOK_SECRET not set — skipping signature verification (INSECURE)',
      );
      return;
    }
    if (!signature) {
      throw new UnauthorizedException('Missing Paystack webhook signature');
    }

    const expected = createHmac('sha512', secret).update(rawBody).digest('hex');

    const sigBuffer = Buffer.from(signature, 'hex');
    const expectedBuffer = Buffer.from(expected, 'hex');

    const valid =
      sigBuffer.length === expectedBuffer.length &&
      timingSafeEqual(sigBuffer, expectedBuffer);

    if (!valid) {
      this.logger.warn(
        'Paystack webhook signature mismatch — request rejected',
      );
      throw new UnauthorizedException('Invalid Paystack webhook signature');
    }
  }

  // ─── Paystack Transfer (vendor payouts) ─────────────────────────────────────

  /**
   * Create a Paystack transfer recipient.
   * Must be done once per bank account before initiating a transfer.
   * Returns a recipient code (e.g. RCP_xxxx) that is stable for the same account.
   */
  async createTransferRecipient(params: {
    name: string;
    accountNumber: string;
    bankCode: string;
  }): Promise<string> {
    const secretKey = this.configService.get<string>('paystack.secretKey');
    const baseUrl   = this.configService.get<string>('paystack.baseUrl');

    try {
      const res = await axios.post(
        `${baseUrl}/transferrecipient`,
        {
          type:           'nuban',
          name:           params.name,
          account_number: params.accountNumber,
          bank_code:      params.bankCode,
          currency:       'NGN',
        },
        {
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 10_000,
        },
      );
      return res.data.data.recipient_code as string;
    } catch (err: any) {
      const message = err?.response?.data?.message ?? err?.message ?? 'Paystack error';
      this.logger.error(`Paystack createTransferRecipient failed: ${message}`);
      throw new BadRequestException(`Payment gateway error: ${message}`);
    }
  }

  /**
   * Initiate a Paystack transfer to a recipient.
   * Amount is in Naira (we convert to kobo internally).
   * Returns the transfer code and initial status.
   */
  async initiateTransfer(params: {
    amountNaira: number;
    recipientCode: string;
    reason: string;
    reference: string;
  }): Promise<{ transferCode: string; status: string }> {
    const secretKey = this.configService.get<string>('paystack.secretKey');
    const baseUrl   = this.configService.get<string>('paystack.baseUrl');

    const amountKobo = Math.round(params.amountNaira * 100);

    try {
      const res = await axios.post(
        `${baseUrl}/transfer`,
        {
          source:    'balance',
          amount:    amountKobo,
          recipient: params.recipientCode,
          reason:    params.reason,
          reference: params.reference,
        },
        {
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 15_000,
        },
      );
      const { transfer_code, status } = res.data.data;
      return { transferCode: transfer_code as string, status: status as string };
    } catch (err: any) {
      const message = err?.response?.data?.message ?? err?.message ?? 'Paystack error';
      this.logger.error(`Paystack initiateTransfer failed: ${message}`);
      throw new BadRequestException(`Payment gateway error: ${message}`);
    }
  }

  // ─── Private: helpers ────────────────────────────────────────────────────────

  private sanitizeTx(tx: PaystackTransaction) {
    return {
      id: tx.id,
      reference: tx.reference,
      amountKobo: tx.amountKobo,
      amountNaira: tx.amountKobo / 100,
      currency: tx.currency,
      conversionRateSnapshot: tx.conversionRateSnapshot,
      washPointsCredited: tx.washPointsCredited,
      status: tx.status,
      channel: tx.channel,
      createdAt: tx.createdAt,
      updatedAt: tx.updatedAt,
    };
  }
}
