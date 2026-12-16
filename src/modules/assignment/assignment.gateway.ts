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
import { Rep } from '../../database/entities/rep.entity';

/**
 * Real-time transport for rep assignment offers. Auth is by JWT on the handshake
 * (`socket.handshake.auth.token`), mirroring SupportGateway. A rep's devices join
 * the room `rep:<repId>`; the assignment engine pushes a lightweight signal there
 * the moment an offer is broadcast to them or withdrawn, so the app refreshes its
 * pending queue instantly instead of waiting out its fallback poll.
 *
 * This is a FOREGROUND accelerator only — FCM still carries offers when the app is
 * backgrounded or killed (a socket cannot). The payloads are deliberately thin: the
 * server stays the source of truth and the app refetches `/assignment/me/rep-requests`
 * on any signal, so a missed or out-of-order event self-heals on the next fetch.
 *
 * Rooms:
 *  - `rep:<repId>`  the rep's connected devices
 */
@WebSocketGateway({
  namespace: '/assignment',
  cors: { origin: true, credentials: true },
})
export class AssignmentGateway implements OnGatewayConnection {
  private readonly logger = new Logger(AssignmentGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    @InjectRepository(Rep) private readonly repRepo: Repository<Rep>,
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

      // Map the authenticated user to their rep profile so the engine can target
      // `rep:<repId>` (broadcasts are keyed on the rep profile id, not the user id).
      const rep = await this.repRepo.findOne({
        where: { userId },
        select: ['id'],
      });
      if (!rep) throw new Error('not a rep');

      client.data.userId = userId;
      client.data.repId = rep.id;
      client.join(`rep:${rep.id}`);
    } catch {
      // Unauthenticated or non-rep sockets are dropped — nothing is emitted to them.
      client.disconnect(true);
    }
  }

  // ─── Server-side emitters (called by AssignmentService after persistence) ───────

  /** A new offer is live for this rep — the app refetches its pending queue. */
  emitRepRequestNew(
    repId: string,
    payload: { orderId: string; orderRef: string; expiresAt: Date | null },
  ): void {
    this.server.to(`rep:${repId}`).emit('request:new', payload);
  }

  /**
   * An offer this rep was holding is no longer actionable (another rep took the
   * order, it expired, or the batch advanced). The app refetches and drops the card.
   */
  emitRepRequestRemoved(repId: string, orderId: string): void {
    this.server.to(`rep:${repId}`).emit('request:removed', { orderId });
  }
}
