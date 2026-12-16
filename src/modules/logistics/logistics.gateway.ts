import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';

/**
 * Real-time transport for customer logistics tracking. Auth is by JWT on the
 * handshake (`socket.handshake.auth.token`), identical to the support gateway.
 * Each connection joins its own `user:<userId>` room; the status subscriber
 * calls [emitUpdate] with the leg owner's id whenever a leg's status changes,
 * so the open tracking screen refreshes without polling.
 */
@WebSocketGateway({
  namespace: '/logistics',
  cors: { origin: true, credentials: true },
})
export class LogisticsGateway implements OnGatewayConnection {
  private readonly logger = new Logger(LogisticsGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  async handleConnection(client: Socket) {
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
      client.data.userId = payload.sub;
      client.join(`user:${payload.sub}`);
    } catch {
      client.disconnect(true);
    }
  }

  /** Push a status change to every device of the leg's owner. */
  emitUpdate(
    userId: string,
    payload: { reference: string; status: string },
  ): void {
    if (!userId || !this.server) return;
    this.server.to(`user:${userId}`).emit('logistics:update', payload);
  }
}
