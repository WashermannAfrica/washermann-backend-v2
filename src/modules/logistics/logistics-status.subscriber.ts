import { Injectable, Logger } from '@nestjs/common';
import {
  DataSource,
  EntitySubscriberInterface,
  InsertEvent,
} from 'typeorm';
import { OrderStatusHistory } from '../../database/entities/order-status-history.entity';
import { Order, isLogisticsFlow } from '../../database/entities/order.entity';
import { LogisticsGateway } from './logistics.gateway';

/**
 * Pushes a realtime tracking update whenever a logistics leg changes status.
 *
 * Every status transition in the platform (payment, assignment, rep pickup /
 * delivery, settlement, admin actions) appends an OrderStatusHistory row, so
 * listening at the persistence layer gives complete, can't-miss coverage from a
 * single hook, with no emit calls scattered across the transition sites. The
 * emit is best-effort and never affects the write.
 */
@Injectable()
export class LogisticsStatusSubscriber
  implements EntitySubscriberInterface<OrderStatusHistory>
{
  private readonly logger = new Logger(LogisticsStatusSubscriber.name);

  constructor(
    dataSource: DataSource,
    private readonly gateway: LogisticsGateway,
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
      if (!order || !order.customerId || !isLogisticsFlow(order.flow)) return;
      this.gateway.emitUpdate(order.customerId, {
        reference: order.reference,
        status: history.toStatus,
      });
    } catch (err) {
      this.logger.warn(
        `logistics status emit skipped for order ${history.orderId}: ${
          (err as Error).message
        }`,
      );
    }
  }
}
