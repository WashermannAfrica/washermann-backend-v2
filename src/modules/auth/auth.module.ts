import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../../database/entities/user.entity';
import { Company } from '../../database/entities/company.entity';
import { CompanyAdmin } from '../../database/entities/company-admin.entity';
import { Vendor } from '../../database/entities/vendor.entity';
import { VendorEarningsWallet } from '../../database/entities/vendor-earnings-wallet.entity';
import { ReferralsModule } from '../referrals/referrals.module';
import { PoliciesModule } from '../policies/policies.module';
import { MarketingModule } from '../marketing/marketing.module';
import { AuthController } from './auth.controller';
import { GuestController } from './guest.controller';
import { AuthService } from './auth.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { JwtRefreshStrategy } from './strategies/jwt-refresh.strategy';

@Module({
  imports: [
    TypeOrmModule.forFeature([User, Company, CompanyAdmin, Vendor, VendorEarningsWallet]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        // Default to access token config; service overrides per token type
        secret: config.get<string>('jwt.accessSecret'),
        signOptions: {
          expiresIn: config.get('jwt.accessExpiresIn') as any,
        },
      }),
    }),
    ReferralsModule,
    PoliciesModule,
    MarketingModule,
  ],
  controllers: [AuthController, GuestController],
  providers: [AuthService, JwtStrategy, JwtRefreshStrategy],
  exports: [AuthService],
})
export class AuthModule {}
