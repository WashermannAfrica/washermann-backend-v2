import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { Order } from '../../database/entities/order.entity';
import { AssignmentBroadcast } from '../../database/entities/assignment-broadcast.entity';
import { OrderStatus } from '../../common/enums/order-status.enum';
import { OrdersService } from '../orders/orders.service';
import { AssignmentService } from '../assignment/assignment.service';
import { PayoutsService } from '../payouts/payouts.service';
import { VendorsService } from '../vendors/vendors.service';
import { OrderDraftsService } from '../order-drafts/order-drafts.service';

@Injectable()
export class TasksService {
  private readonly logger = new Logger(TasksService.name);

  constructor(
    @InjectRepository(Order)
    private orderRepository: Repository<Order>,

    @InjectRepository(AssignmentBroadcast)
    private broadcastRepository: Repository<AssignmentBroadcast>,

    private ordersService: OrdersService,
    private assignmentService: AssignmentService,
    private payoutsService: PayoutsService,
    private vendorsService: VendorsService,
    private orderDraftsService: OrderDraftsService,
  ) {}

  // ─── Resumable order-draft housekeeping ────────────────────────────────────────
  /**
   * Runs daily. Deletes resumable order drafts (the pre-submission snapshots)
   * that have not been touched in 14 days, so abandoned carts do not accumulate.
   */
  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async purgeAbandonedOrderDrafts() {
    try {
      const n = await this.orderDraftsService.purgeOlderThan(14);
      if (n > 0) this.logger.log(`Order drafts: purged ${n} abandoned draft(s)`);
    } catch (err) {
      this.logger.error('Order-draft purge failed', err as Error);
    }
  }

  // ─── Payout withholding auto-release (WS4 1.10) ────────────────────────────────
  /**
   * Runs daily. Releases any payout whose investigation hold has lapsed
   * (autoReleaseAt in the past) back to PENDING for normal processing.
   */
  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async releaseExpiredPayoutHolds() {
    try {
      const n = await this.payoutsService.autoReleaseExpiredHolds();
      if (n > 0) this.logger.log(`Payout holds: auto-released ${n} expired hold(s)`);
    } catch (err) {
      this.logger.error(`Payout hold auto-release failed — ${(err as Error).message}`);
    }
  }

  // ─── Earnings-deduction auto-apply (WS4 1.11) ──────────────────────────────────
  /** Runs daily. Applies deductions whose vendor response window has lapsed. */
  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async applyDueDeductions() {
    try {
      const n = await this.vendorsService.applyDueDeductions();
      if (n > 0) this.logger.log(`Deductions: applied ${n} due deduction(s)`);
    } catch (err) {
      this.logger.error(`Deduction auto-apply failed — ${(err as Error).message}`);
    }
  }

  // ─── Draft-order expiry ────────────────────────────────────────────────────────
  /** Runs hourly. Auto-cancels unpaid draft orders past the configured window. */
  @Cron(CronExpression.EVERY_HOUR)
  async expireStaleDrafts() {
    try {
      const n = await this.ordersService.expireStaleDrafts();
      if (n > 0) this.logger.log(`Draft expiry: cancelled ${n} unpaid draft order(s)`);
    } catch (err) {
      this.logger.error(`Draft expiry failed — ${(err as Error).message}`);
    }
  }

  // ─── Uncollected-garment sweep (WS4 1.6) ───────────────────────────────────────
  /** Runs daily. Sends follow-up uncollected notices and abandons long-uncollected orders. */
  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async sweepUncollectedOrders() {
    try {
      const { notices, abandoned } = await this.ordersService.sweepUncollected();
      if (notices || abandoned) this.logger.log(`Uncollected sweep: ${notices} notice(s), ${abandoned} abandoned`);
    } catch (err) {
      this.logger.error(`Uncollected sweep failed — ${(err as Error).message}`);
    }
  }

  // ─── Escrow auto-release ──────────────────────────────────────────────────────
  /**
   * Runs every 15 minutes.
   *
   * Finds all orders in DELIVERED status whose `autoCompleteAt` timestamp has
   * passed and auto-completes them — releasing escrow to the vendor and crediting
   * the rep pseudo-wallet. This prevents funds from being locked indefinitely when
   * a customer does not manually confirm delivery.
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async autoReleaseEscrow() {
    const now = new Date();

    const overdueOrders = await this.orderRepository.find({
      where: {
        status:          OrderStatus.DELIVERED,
        autoCompleteAt:  LessThan(now),
      },
    });

    if (overdueOrders.length === 0) return;

    this.logger.log(`Auto-release: ${overdueOrders.length} overdue order(s) found`);

    for (const order of overdueOrders) {
      try {
        await this.ordersService.completeOrder(order.id, null, 'system');
        this.logger.log(`Auto-release: completed order ${order.id} (ref=${order.reference})`);
      } catch (err) {
        this.logger.error(
          `Auto-release: failed to complete order ${order.id} — ${(err as Error).message}`,
        );
      }
    }
  }

  // ─── Assignment broadcast expiry ──────────────────────────────────────────────
  /**
   * Runs every minute.
   *
   * Finds all pending assignment broadcasts that have passed their `expiresAt`
   * window without a response. Marks them as expired, then re-broadcasts to the
   * next available batch of reps or vendors.
   *
   * If no more candidates are found after expiry, the order stays in its current
   * status and the admin is notified via the status history log.
   */
  /**
   * Safety net for the placeOrder auto-start: any order still PAID after ~60s
   * with no rep broadcast (fire-and-forget failed, or process restarted
   * mid-placement) gets its assignment started here.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async sweepStalePaidOrders() {
    const cutoff = new Date(Date.now() - 60_000);
    const stale = await this.orderRepository.find({
      where: { status: OrderStatus.PAID, createdAt: LessThan(cutoff) },
      take: 20,
    });
    for (const order of stale) {
      const existing = await this.broadcastRepository.count({
        where: { orderId: order.id, targetType: 'rep' },
      });
      if (existing > 0) continue;
      try {
        this.logger.warn(`Order ${order.reference} stuck in PAID — auto-starting assignment`);
        await this.assignmentService.startRepAssignment(order.id);
      } catch (err) {
        this.logger.error(`Sweep auto-start failed for ${order.reference}: ${(err as Error).message}`);
      }
    }
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async expireAssignmentBroadcasts() {
    const now = new Date();

    // Find expired pending broadcasts
    const expired = await this.broadcastRepository.find({
      where: {
        status:    'pending' as any,
        expiresAt: LessThan(now),
      },
    });

    if (expired.length === 0) return;

    // Group by (orderId, targetType) — one re-broadcast call per group
    const groups = new Map<string, { orderId: string; targetType: 'rep' | 'vendor'; batchNumber: number }>();

    for (const broadcast of expired) {
      broadcast.status = 'expired' as any;
      await this.broadcastRepository.save(broadcast);

      const key = `${broadcast.orderId}:${broadcast.targetType}`;
      if (!groups.has(key)) {
        groups.set(key, {
          orderId:     broadcast.orderId,
          targetType:  broadcast.targetType as 'rep' | 'vendor',
          batchNumber: broadcast.batchNumber + 1,
        });
      } else {
        // Track the highest batch number in this expiry group
        const existing = groups.get(key)!;
        if (broadcast.batchNumber + 1 > existing.batchNumber) {
          existing.batchNumber = broadcast.batchNumber + 1;
        }
      }
    }

    this.logger.log(
      `Assignment expiry: ${expired.length} broadcast(s) expired across ${groups.size} order/type group(s)`,
    );

    // Re-broadcast for each distinct group
    for (const { orderId, targetType, batchNumber } of groups.values()) {
      try {
        const order = await this.orderRepository.findOne({ where: { id: orderId } });
        if (!order) continue;

        if (targetType === 'rep') {
          await this.assignmentService.broadcastReps(orderId, order.areaId, batchNumber);
        } else {
          await this.assignmentService.broadcastVendors(orderId, order.areaId, batchNumber);
        }

        this.logger.log(
          `Assignment expiry: re-broadcast ${targetType}s for order ${orderId} (batch ${batchNumber})`,
        );
      } catch (err) {
        this.logger.error(
          `Assignment expiry: re-broadcast failed for order ${orderId} — ${(err as Error).message}`,
        );
      }
    }
  }
}
