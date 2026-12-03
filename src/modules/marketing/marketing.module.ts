import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { WaitlistSignup } from '../../database/entities/waitlist-signup.entity';
import { WashRepApplication } from '../../database/entities/wash-rep-application.entity';
import { MarketingController } from './marketing.controller';
import { WashRepApplicationsController } from './washrep-applications.controller';
import { MarketingService } from './marketing.service';

@Module({
  imports: [TypeOrmModule.forFeature([WaitlistSignup, WashRepApplication])],
  controllers: [MarketingController, WashRepApplicationsController],
  providers: [MarketingService],
  exports: [MarketingService],
})
export class MarketingModule {}
