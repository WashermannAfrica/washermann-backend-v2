import {
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Request,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { PayoutsService } from './payouts.service';
import { RequestPayoutDto } from './dto/request-payout.dto';
import { HoldPayoutDto } from './dto/hold-payout.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '../../common/enums/roles.enum';
import { PayoutStatus } from '../../common/enums/payout-status.enum';
import { VendorsService } from '../vendors/vendors.service';
import { RepsService } from '../reps/reps.service';

@ApiTags('Payouts')
@Controller('payouts')
export class PayoutsController {
  constructor(
    private readonly payoutsService: PayoutsService,
    private readonly vendorsService: VendorsService,
    private readonly repsService: RepsService,
  ) {}

  // ─── Vendor: request payout ───────────────────────────────────────────────────

  @Post('vendor/request')
  @Roles(Role.VENDOR)
  @ApiOperation({ summary: 'Request a payout (vendor)' })
  async requestPayout(
    @Body() dto: RequestPayoutDto,
    @Request() req: { user: { sub: string } },
  ) {
    const vendor = await this.vendorsService.findByUserId(req.user.sub);
    return this.payoutsService.requestPayout(vendor.id, dto);
  }

  // ─── Vendor: own payout history ───────────────────────────────────────────────

  @Get('vendor/me')
  @Roles(Role.VENDOR)
  @ApiOperation({ summary: 'Get own payout history (vendor)' })
  async myPayouts(
    @Request() req: { user: { sub: string } },
    @Query('page',  new DefaultValuePipe(1),  ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ) {
    const vendor = await this.vendorsService.findByUserId(req.user.sub);
    return this.payoutsService.getVendorPayouts(vendor.id, page, limit);
  }

  // ─── Rep: request payout ───────────────────────────────────────────────────────

  @Post('rep/request')
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Request a commission payout (rep)' })
  async requestRepPayout(
    @Body() dto: RequestPayoutDto,
    @Request() req: { user: { sub: string } },
  ) {
    const rep = await this.repsService.findByUserId(req.user.sub);
    return this.payoutsService.requestRepPayout(rep.id, dto);
  }

  // ─── Rep: own payout history ───────────────────────────────────────────────────

  @Get('rep/me')
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Get own payout history (rep)' })
  async myRepPayouts(
    @Request() req: { user: { sub: string } },
    @Query('page',  new DefaultValuePipe(1),  ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ) {
    const rep = await this.repsService.findByUserId(req.user.sub);
    return this.payoutsService.getRepPayouts(rep.id, page, limit);
  }

  // ─── Admin: list all payouts ──────────────────────────────────────────────────

  @Get()
  @Roles(Role.ADMIN, Role.FINANCE)
  @ApiOperation({ summary: 'List all payout requests (admin/finance)' })
  @ApiQuery({ name: 'page',            required: false, type: Number })
  @ApiQuery({ name: 'limit',           required: false, type: Number })
  @ApiQuery({ name: 'vendorId',        required: false, type: String })
  @ApiQuery({ name: 'repId',           required: false, type: String })
  @ApiQuery({ name: 'beneficiaryType', required: false, enum: ['vendor', 'rep'] })
  @ApiQuery({ name: 'status',          required: false, enum: PayoutStatus })
  findAll(
    @Query('page',            new DefaultValuePipe(1),  ParseIntPipe) page: number,
    @Query('limit',           new DefaultValuePipe(20), ParseIntPipe) limit: number,
    @Query('vendorId')        vendorId?: string,
    @Query('repId')           repId?: string,
    @Query('beneficiaryType') beneficiaryType?: 'vendor' | 'rep',
    @Query('status')          status?: PayoutStatus,
  ) {
    return this.payoutsService.findAll({ page, limit, vendorId, repId, beneficiaryType, status });
  }

  // ─── Admin: approve payout ────────────────────────────────────────────────────

  @Post(':id/approve')
  @Roles(Role.ADMIN, Role.FINANCE)
  @ApiOperation({ summary: 'Approve a payout request (admin/finance)' })
  approvePayout(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: { user: { sub: string } },
  ) {
    return this.payoutsService.approvePayout(id, req.user.sub);
  }

  // ─── Admin: withhold / release a payout (investigation window) ──────────────────

  @Post(':id/hold')
  @Roles(Role.ADMIN, Role.FINANCE)
  @ApiOperation({ summary: 'Withhold a pending payout for investigation (auto-releases after the window)' })
  holdPayout(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: HoldPayoutDto,
    @Request() req: { user: { sub: string } },
  ) {
    return this.payoutsService.holdPayout(id, req.user.sub, dto.reason);
  }

  @Post(':id/release')
  @Roles(Role.ADMIN, Role.FINANCE)
  @ApiOperation({ summary: 'Release a withheld payout back to pending' })
  releasePayout(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: { user: { sub: string } },
  ) {
    return this.payoutsService.releasePayout(id, req.user.sub, 'manual');
  }
}
