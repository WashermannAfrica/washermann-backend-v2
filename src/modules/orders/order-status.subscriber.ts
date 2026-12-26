import { Injectable, Logger } from '@nestjs/common';
import {
  DataSource,
  EntitySubscriberInterface,
  InsertEvent,
} from 'typeorm';
import { OrderStatusHistory } from '../../database/entities/order-status-history.entity';
import { Order } from '../../database/entities/order.entity';
import { OrdersGateway } from './orders.gateway';

/**
 * Pushes a realtime status signal to the order's customer, rep and vendor on every
 * transition, for ALL flows (wash + logistics).
 *
 * Every status transition in the platform (payment, assignment, rep pickup /
 * garment log / delivery, vendor progress, settlement, admin overrides, the
 * abandon cron) appends an OrderStatusHistory row, so listening at the persistence
 * layer gives complete, can't-miss coverage from a single hook, with no emit calls
 * scattered across the transition sites. The emit is best-effort and never affects
 * the write; clients refetch on the signal, so a premature emit from an
 * uncommitted transaction (or a dropped event) self-heals on the next fetch.
 *
 * This complements LogisticsStatusSubscriber (which drives the customer tracking
 * screen on the `/logistics` namespace); here we cover the `/orders` namespace used
 * by the customer order detail, the rep app and the vendor app.
 */
@Injectable()
export class OrderStatusSubscriber
  implements EntitySubscriberInterface<OrderStatusHistory>
{
  private readonly logger = new Logger(OrderStatusSubscriber.name);

  constructor(
    dataSource: DataSource,
    private readonly gateway: OrdersGateway,
  ) {
    dataSource.subscribers.push(this);
  }

  listenTo() {
    return OrderStatusHistory;
  }

  async afterInsert(event: InsertEvent<OrderStatusHistory>): Promise<void> {
    const history = event.entity;
    if (!history?.orderId || !history.toStatus) return;
    try {
      const order = await event.manager.findOne(Order, {
        where: { id: history.orderId },
      });
      if (!order) return;
      this.gateway.emitOrderStatus(order);
    } catch (err) {
      this.logger.warn(
        `order status emit skipped for order ${history.orderId}: ${
          (err as Error).message
        }`,
      );
    }
  }
}
