import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { Order } from '../../database/entities/order.entity';
import { Vendor } from '../../database/entities/vendor.entity';
import { User } from '../../database/entities/user.entity';
import { LogisticsController } from './logistics.controller';
import { LogisticsService } from './logistics.service';
import { LogisticsGateway } from './logistics.gateway';
import { LogisticsStatusSubscriber } from './logistics-status.subscriber';
import { TransportModule } from '../transport/transport.module';
import { PlatformConfigModule } from '../platform-config/platform-config.module';
import { PricingModule } from '../pricing/pricing.module';
import { AreasModule } from '../areas/areas.module';
import { OrdersModule } from '../orders/orders.module';
import { RepsModule } from '../reps/reps.module';
import { WalletsModule } from '../wallets/wallets.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Order, Vendor, User]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('jwt.accessSecret'),
      }),
    }),
    TransportModule,
    PlatformConfigModule,
    PricingModule,
    AreasModule,
    OrdersModule,
    RepsModule,
    WalletsModule,
    NotificationsModule,
  ],
  controllers: [LogisticsController],
  providers: [LogisticsService, LogisticsGateway, LogisticsStatusSubscriber],
  exports: [LogisticsService],
})
export class LogisticsModule {}
