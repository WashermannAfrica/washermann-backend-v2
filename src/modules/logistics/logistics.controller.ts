import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Request } from '@nestjs/common';
import { ApiOperation, ApiTags, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean, IsIn, IsLatitude, IsLongitude, IsNotEmpty, IsOptional, IsString, IsUUID, IsDateString, MaxLength, ValidateIf, ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { LogisticsService } from './logistics.service';
import { RepsService } from '../reps/reps.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '../../common/enums/roles.enum';
import { Public } from '../../common/decorators/public.decorator';

class RecipientDto {
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(160) name: string;
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(40) phone: string;
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(1000) address: string;
  @ApiProperty() @IsLatitude() latitude: number;
  @ApiProperty() @IsLongitude() longitude: number;
}

class VendorLogisticsDto {
  @ApiProperty({ description: "The vendor's own profile id (must be your vendor account)" })
  @IsUUID() vendorId: string;

  @ApiProperty({ type: RecipientDto })
  @ValidateNested() @Type(() => RecipientDto) recipient: RecipientDto;

  @ApiPropertyOptional() @IsOptional() @IsDateString() scheduledPickupAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) note?: string;

  @ApiPropertyOptional({
    enum: ['on_creation', 'on_arrival'],
    description:
      "When the leg is paid: 'on_creation' (pay to dispatch, default) or 'on_arrival' (dispatch unpaid, vendor pays self on arrival). 'on_arrival' cannot use a shared 'sponsor' payment link.",
  })
  @IsOptional() @IsIn(['on_creation', 'on_arrival'])
  paymentTiming?: 'on_creation' | 'on_arrival';
}

class CustomerCollectDto {
  @ApiProperty({ description: 'The platform vendor you handed your clothes to' })
  @IsUUID() vendorId: string;

  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(1000) customerAddress: string;
  @ApiProperty() @IsLatitude() latitude: number;
  @ApiProperty() @IsLongitude() longitude: number;
  @ApiPropertyOptional() @IsOptional() @IsDateString() scheduledPickupAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

class CustomerBookDto {
  @ApiProperty({
    enum: ['collect', 'send', 'round_trip'],
    description:
      "'collect' = vendor → you (bring ready clothes back); 'send' = you → vendor (drop clothes off); 'round_trip' = you → vendor now, back later",
  })
  @IsIn(['collect', 'send', 'round_trip'])
  service: 'collect' | 'send' | 'round_trip';

  @ApiProperty({ description: 'True when the vendor is on Washermann (use vendorId); false to type the vendor in' })
  @IsBoolean() onPlatform: boolean;

  // Platform vendor (when onPlatform)
  @ApiPropertyOptional({ description: 'Platform vendor id — required when onPlatform is true' })
  @ValidateIf((o) => o.onPlatform) @IsUUID() vendorId?: string;

  // Off-platform vendor the customer types in (when onPlatform is false)
  @ApiPropertyOptional() @ValidateIf((o) => !o.onPlatform) @IsNotEmpty() @IsString() @MaxLength(160) vendorName?: string;
  @ApiPropertyOptional() @ValidateIf((o) => !o.onPlatform) @IsNotEmpty() @IsString() @MaxLength(40) vendorPhone?: string;
  @ApiPropertyOptional() @ValidateIf((o) => !o.onPlatform) @IsNotEmpty() @IsString() @MaxLength(1000) vendorAddress?: string;
  @ApiPropertyOptional() @ValidateIf((o) => !o.onPlatform) @IsLatitude() vendorLatitude?: number;
  @ApiPropertyOptional() @ValidateIf((o) => !o.onPlatform) @IsLongitude() vendorLongitude?: number;

  // The customer's end of the trip
  @ApiProperty() @IsNotEmpty() @IsString() @MaxLength(1000) customerAddress: string;
  @ApiProperty() @IsLatitude() customerLatitude: number;
  @ApiProperty() @IsLongitude() customerLongitude: number;

  @ApiPropertyOptional() @IsOptional() @IsDateString() scheduledPickupAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

class GuestLogisticsDto {
  @ApiProperty({
    enum: ['logistics_delivery', 'logistics_collect'],
    description: "'logistics_delivery' = shop → customer, 'logistics_collect' = customer → shop",
  })
  @IsIn(['logistics_delivery', 'logistics_collect'])
  flow: 'logistics_delivery' | 'logistics_collect';

  @ApiProperty({ description: "The guest operator's shop/laundry address (origin or destination per flow)" })
  @IsNotEmpty() @IsString() @MaxLength(1000) shopAddress: string;
  @ApiProperty() @IsLatitude() shopLatitude: number;
  @ApiProperty() @IsLongitude() shopLongitude: number;

  @ApiProperty({ type: RecipientDto, description: 'The customer end of the trip (name, phone, address, coordinates)' })
  @ValidateNested() @Type(() => RecipientDto) recipient: RecipientDto;

  @ApiPropertyOptional() @IsOptional() @IsDateString() scheduledPickupAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

class PaymentLinkDto {
  @ApiPropertyOptional({ enum: ['self', 'sponsor'], description: "'self' = the requester pays, 'sponsor' = shareable recipient link" })
  @IsOptional() @IsIn(['self', 'sponsor']) purpose?: 'self' | 'sponsor';
}

class AdminCancelDto {
  @ApiPropertyOptional({ description: 'Reason recorded on the leg and shown in its timeline' })
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

type Req = { user: { sub: string } };

@ApiTags('Logistics')
@Controller('logistics')
export class LogisticsController {
  constructor(
    private readonly logisticsService: LogisticsService,
    private readonly repsService: RepsService,
  ) {}

  // ─── Vendor-initiated ─────────────────────────────────────────────────────────

  @Post('delivery')
  @Roles(Role.VENDOR)
  @ApiOperation({ summary: 'Vendor: request delivery of already-washed clothes to a recipient' })
  delivery(@Body() dto: VendorLogisticsDto, @Request() req: Req) {
    return this.logisticsService.createDelivery(req.user.sub, dto);
  }

  @Post('collect')
  @Roles(Role.VENDOR)
  @ApiOperation({ summary: "Vendor: request collection of a recipient's clothes to the shop" })
  collect(@Body() dto: VendorLogisticsDto, @Request() req: Req) {
    return this.logisticsService.createCollect(req.user.sub, dto);
  }

  @Post('round-trip')
  @Roles(Role.VENDOR)
  @ApiOperation({ summary: 'Vendor: start a round trip (collect now; mark ready to deliver later)' })
  roundTrip(@Body() dto: VendorLogisticsDto, @Request() req: Req) {
    return this.logisticsService.createRoundTrip(req.user.sub, dto);
  }

  @Post(':id/ready-to-deliver')
  @Roles(Role.VENDOR)
  @ApiOperation({ summary: 'Vendor: mark a round-trip collect leg ready — spawns the delivery leg' })
  ready(@Param('id', ParseUUIDPipe) id: string, @Request() req: Req) {
    return this.logisticsService.markReadyToDeliver(id, req.user.sub);
  }

  // ─── Customer-initiated ───────────────────────────────────────────────────────

  @Post('customer-collect')
  @ApiOperation({ summary: 'Customer: collect clothes you handed to a platform vendor off-app' })
  customerCollect(@Body() dto: CustomerCollectDto, @Request() req: Req) {
    return this.logisticsService.createCustomerCollect(req.user.sub, dto);
  }

  @Post('customer/book')
  @ApiOperation({
    summary:
      'Customer: book logistics (collect / send / round trip) to a platform vendor (by id) or an off-platform vendor (typed in)',
  })
  customerBook(@Body() dto: CustomerBookDto, @Request() req: Req) {
    return this.logisticsService.createCustomerBooking(req.user.sub, {
      service: dto.service,
      onPlatform: dto.onPlatform,
      vendorId: dto.vendorId,
      vendor: dto.onPlatform
        ? undefined
        : {
            name: dto.vendorName!,
            phone: dto.vendorPhone!,
            address: dto.vendorAddress!,
            latitude: dto.vendorLatitude!,
            longitude: dto.vendorLongitude!,
          },
      customer: {
        address: dto.customerAddress,
        latitude: dto.customerLatitude,
        longitude: dto.customerLongitude,
      },
      scheduledPickupAt: dto.scheduledPickupAt,
      note: dto.note,
    });
  }

  @Post(':id/customer/ready-to-deliver')
  @ApiOperation({
    summary:
      'Customer: mark your off-platform round-trip collect leg ready — spawns the return (vendor → you) delivery leg',
  })
  customerReady(@Param('id', ParseUUIDPipe) id: string, @Request() req: Req) {
    return this.logisticsService.markReadyToDeliver(id, req.user.sub);
  }

  // ─── Guest (account-less operator) ────────────────────────────────────────────
  // Requires a session (global JwtAuthGuard) but no role — a phone-verified guest
  // user issued a token at /guest/verify qualifies. Both endpoints are typed in.

  @Post('guest')
  @ApiOperation({ summary: 'Guest operator: book a pickup/delivery (both endpoints supplied; vendor_id null)' })
  guest(@Body() dto: GuestLogisticsDto, @Request() req: Req) {
    return this.logisticsService.createGuestLeg(req.user.sub, dto);
  }

  // ─── Payment ──────────────────────────────────────────────────────────────────

  @Post(':id/pay-wallet')
  @ApiOperation({ summary: 'Pay a logistics leg from your WashPoints wallet (customer flow)' })
  payWallet(@Param('id', ParseUUIDPipe) id: string, @Request() req: Req) {
    return this.logisticsService.payFromWallet(id, req.user.sub);
  }

  @Post(':id/payment-link')
  @ApiOperation({ summary: 'Create a card payment link for a logistics leg (vendor pays or recipient link)' })
  paymentLink(@Param('id', ParseUUIDPipe) id: string, @Body() dto: PaymentLinkDto, @Request() req: Req) {
    return this.logisticsService.createPaymentLink(id, req.user.sub, dto.purpose ?? 'self');
  }

  // ─── Rep leg actions ──────────────────────────────────────────────────────────

  @Post(':id/picked-up')
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Rep: mark the leg picked up at origin' })
  async pickedUp(@Param('id', ParseUUIDPipe) id: string, @Request() req: Req) {
    const rep = await this.repsService.findByUserId(req.user.sub);
    return this.logisticsService.repPickedUp(id, rep.id);
  }

  @Post(':id/delivered')
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Rep: mark the leg delivered at destination (settles the leg)' })
  async delivered(@Param('id', ParseUUIDPipe) id: string, @Request() req: Req) {
    const rep = await this.repsService.findByUserId(req.user.sub);
    return this.logisticsService.repDelivered(id, rep.id);
  }

  // ─── Admin leg lifecycle (ops console) ───────────────────────────────────────

  @Post(':id/admin/picked-up')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: mark a scheduled leg picked up at origin' })
  adminPickedUp(@Param('id', ParseUUIDPipe) id: string, @Request() req: Req) {
    return this.logisticsService.adminMarkPickedUp(id, req.user.sub);
  }

  @Post(':id/admin/delivered')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: mark a picked-up leg delivered (settles the leg)' })
  adminDelivered(@Param('id', ParseUUIDPipe) id: string, @Request() req: Req) {
    return this.logisticsService.adminMarkDelivered(id, req.user.sub);
  }

  @Post(':id/admin/ready-to-deliver')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: mark an off-platform round-trip collect leg ready — spawns the delivery leg' })
  adminReady(@Param('id', ParseUUIDPipe) id: string, @Request() req: Req) {
    return this.logisticsService.markReadyToDeliver(id, req.user.sub, { asAdmin: true });
  }

  @Post(':id/admin/cancel')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: cancel a logistics leg before pickup (refunds the payer if already paid)' })
  adminCancel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: AdminCancelDto, @Request() req: Req) {
    return this.logisticsService.adminCancel(id, req.user.sub, dto.reason ?? '');
  }

  // ─── Public tracking ──────────────────────────────────────────────────────────

  @Get('track/:token')
  @Public()
  @ApiOperation({ summary: 'Public: track a logistics leg by its recipient tracking token' })
  track(@Param('token') token: string) {
    return this.logisticsService.trackByToken(token);
  }

  @Get('track/:token/details')
  @ApiOperation({
    summary:
      'Owner: full tracking (status, timeline history, assigned rider, scheduled pickup) for your own logistics leg',
  })
  trackDetails(@Param('token') token: string, @Request() req: Req) {
    return this.logisticsService.trackDetails(token, req.user.sub);
  }
}
