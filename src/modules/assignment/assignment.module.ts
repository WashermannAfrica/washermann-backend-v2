import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { Rep } from '../../database/entities/rep.entity';
import { Vendor } from '../../database/entities/vendor.entity';
import { Order } from '../../database/entities/order.entity';
import { AssignmentBroadcast } from '../../database/entities/assignment-broadcast.entity';
import { OrderStatusHistory } from '../../database/entities/order-status-history.entity';
import { AssignmentController } from './assignment.controller';
import { AssignmentService } from './assignment.service';
import { AssignmentGateway } from './assignment.gateway';
import { AreasModule } from '../areas/areas.module';
import { PlatformConfigModule } from '../platform-config/platform-config.module';
import { OrdersModule } from '../orders/orders.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Rep, Vendor, Order, AssignmentBroadcast, OrderStatusHistory]),
    // JWT verification for the WebSocket handshake (same secret as the HTTP guards).
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({ secret: config.get<string>('jwt.accessSecret') }),
    }),
    AreasModule,
    PlatformConfigModule,
    forwardRef(() => OrdersModule),
  ],
  controllers: [AssignmentController],
  providers: [AssignmentService, AssignmentGateway],
  exports: [AssignmentService],
})
export class AssignmentModule {}
