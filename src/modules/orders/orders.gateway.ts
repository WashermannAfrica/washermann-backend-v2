import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import {
  OnGatewayConnection,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Repository } from 'typeorm';
import { Order } from '../../database/entities/order.entity';
import { Rep } from '../../database/entities/rep.entity';
import { Vendor } from '../../database/entities/vendor.entity';

/**
 * Real-time order-status transport. Auth is by JWT on the handshake
 * (`socket.handshake.auth.token`), mirroring AssignmentGateway. On connect, a
 * client joins a room for every identity the user holds, so a single emit reaches
 * whichever of the three parties is watching that order:
 *  - `user:<userId>`    the customer's connected devices (customerId == userId)
 *  - `rep:<repId>`      the rep's devices (if the user has a rep profile)
 *  - `vendor:<vendorId>` the vendor's devices (if the user has a vendor profile)
 *
 * Whenever an order's status changes (rep/vendor/admin/system), the service calls
 * `emitOrderStatus(order)` which pushes a thin `order:status` signal to all three
 * rooms. The payload is deliberately light: the server stays the source of truth
 * and the app refetches the order (or its list) on any signal, so a missed or
 * out-of-order event self-heals on the next fetch. This is a FOREGROUND
 * accelerator only; push/FCM still carries status news when an app is backgrounded.
 */
@WebSocketGateway({
  namespace: '/orders',
  cors: { origin: true, credentials: true },
})
export class OrdersGateway implements OnGatewayConnection {
  private readonly logger = new Logger(OrdersGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    @InjectRepository(Rep) private readonly repRepo: Repository<Rep>,
    @InjectRepository(Vendor) private readonly vendorRepo: Repository<Vendor>,
  ) {}

  async handleConnection(client: Socket): Promise<void> {
    try {
      const token =
        client.handshake.auth?.token ||
        (client.handshake.query?.token as string) ||
        (client.handshake.headers?.authorization as string)?.replace(
          /^Bearer\s+/i,
          '',
        );
      if (!token) throw new Error('no token');

      const payload = await this.jwt.verifyAsync(token, {
        secret: this.config.get<string>('jwt.accessSecret'),
      });
      const userId: string = payload.sub;

      client.data.userId = userId;
      client.join(`user:${userId}`);

      // Join the rep / vendor rooms too, if the user has those profiles, so the
      // same socket receives updates addressed to any role they act in.
      const [rep, vendor] = await Promise.all([
        this.repRepo.findOne({ where: { userId }, select: ['id'] }),
        this.vendorRepo.findOne({ where: { userId }, select: ['id'] }),
      ]);
      if (rep) client.join(`rep:${rep.id}`);
      if (vendor) client.join(`vendor:${vendor.id}`);
    } catch {
      // Unauthenticated sockets are dropped — nothing is emitted to them.
      client.disconnect(true);
    }
  }

  /**
   * Push a status signal to the order's customer, rep and vendor (whichever are
   * set). Safe to call from inside a request path: it never throws (a socket that
   * is down must not break the HTTP transition that triggered it).
   */
  emitOrderStatus(order: Pick<Order, 'id' | 'reference' | 'status' | 'flow' | 'customerId' | 'repId' | 'vendorId'>): void {
    try {
      const payload = {
        orderId: order.id,
        reference: order.reference,
        status: order.status,
        flow: order.flow,
        at: new Date().toISOString(),
      };
      if (order.customerId) {
        this.server.to(`user:${order.customerId}`).emit('order:status', payload);
      }
      if (order.repId) {
        this.server.to(`rep:${order.repId}`).emit('order:status', payload);
      }
      if (order.vendorId) {
        this.server.to(`vendor:${order.vendorId}`).emit('order:status', payload);
      }
    } catch (err) {
      this.logger.warn(`emitOrderStatus failed for ${order?.id}: ${String(err)}`);
    }
  }
}
