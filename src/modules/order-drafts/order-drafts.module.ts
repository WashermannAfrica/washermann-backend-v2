import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OrderDraft } from '../../database/entities/order-draft.entity';
import { OrderDraftsController } from './order-drafts.controller';
import { OrderDraftsService } from './order-drafts.service';

@Module({
  imports: [TypeOrmModule.forFeature([OrderDraft])],
  controllers: [OrderDraftsController],
  providers: [OrderDraftsService],
  exports: [OrderDraftsService],
})
export class OrderDraftsModule {}
