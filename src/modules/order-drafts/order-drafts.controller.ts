import {
  Body,
  Controller,
  Delete,
  Get,
  Put,
  Query,
  Request,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { OrderDraftsService } from './order-drafts.service';
import { SaveDraftDto } from './dto/save-draft.dto';
import { OrderDraftFlow } from '../../database/entities/order-draft.entity';

@ApiTags('Order drafts')
@Controller('order-drafts')
export class OrderDraftsController {
  constructor(private readonly service: OrderDraftsService) {}

  @Put()
  @ApiOperation({
    summary: 'Save (upsert) the current order draft for a flow; last-write-wins',
  })
  save(
    @Body() dto: SaveDraftDto,
    @Request() req: { user: { sub: string } },
  ) {
    return this.service.save(req.user.sub, dto);
  }

  @Get()
  @ApiOperation({ summary: "List the user's resumable order drafts" })
  list(@Request() req: { user: { sub: string } }) {
    return this.service.listForUser(req.user.sub);
  }

  @Delete()
  @ApiOperation({ summary: 'Discard the user draft for a flow' })
  @ApiQuery({ name: 'flowKind', required: true, enum: ['wash', 'logistics'] })
  remove(
    @Query('flowKind') flowKind: OrderDraftFlow,
    @Request() req: { user: { sub: string } },
  ) {
    return this.service.remove(req.user.sub, flowKind);
  }
}
