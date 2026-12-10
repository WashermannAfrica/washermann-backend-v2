import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IsArray, IsEmail, IsEnum, IsIn, IsNotEmpty, IsNumber, IsOptional, IsBoolean, IsString, MaxLength } from 'class-validator';
import { ReferralsService } from './referrals.service';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '../../common/enums/roles.enum';

class UpsertRewardRuleDto {
  @IsIn(['sales_rep', 'rep', 'customer', 'vendor']) referrerType: 'sales_rep' | 'rep' | 'customer' | 'vendor';
  @IsIn(['customer', 'vendor']) referredType: 'customer' | 'vendor';
  @IsOptional() @IsEnum(['fixed', 'percent']) kind?: 'fixed' | 'percent';
  @IsOptional() @IsNumber() value?: number;
  @IsOptional() @IsNumber() vendorApprovalBonus?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

class InviteVendorDto {
  @IsNotEmpty() @IsString() @MaxLength(160) name: string;
  @IsNotEmpty() @IsString() @MaxLength(40) phone: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsArray() @IsIn(['email', 'whatsapp', 'sms'], { each: true })
  channels?: Array<'email' | 'whatsapp' | 'sms'>;
}

class RejectReferralDto {
  @IsOptional() @IsString() note?: string;
  @IsOptional() @IsBoolean() fraud?: boolean;
}

class ClawbackReferralDto {
  @IsString() reason: string;
}

class AdjustReferralDto {
  @IsNumber() rewardAmount: number;
  @IsOptional() @IsString() note?: string;
}

class ReconcileRewardDto {
  @IsNumber() fromValue: number;
  @IsNumber() toValue: number;
  @IsOptional() @IsIn(['sales_rep', 'rep', 'customer', 'vendor'], { each: true })
  referrerTypes?: Array<'sales_rep' | 'rep' | 'customer' | 'vendor'>;
  @IsOptional() @IsString() note?: string;
}

@ApiTags('Referrals')
@Controller('referrals')
export class ReferralsController {
  constructor(private readonly service: ReferralsService) {}

  @Public()
  @Get('validate')
  @ApiOperation({ summary: 'Validate a referral code (public — used at signup)' })
  validate(@Query('code') code: string) {
    return this.service.validate(code ?? '');
  }

  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'My referral code, referrals and payout summary' })
  me(@CurrentUser('id') userId: string) {
    return this.service.myReferrals(userId);
  }

  @Post('invite-vendor')
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Invite an off-platform vendor (email / WhatsApp / SMS) with my referral code so my booking can proceed and I get credited when they join',
  })
  inviteVendor(@Body() dto: InviteVendorDto, @CurrentUser('id') userId: string) {
    return this.service.inviteVendor(userId, dto);
  }

  @Get('user/:userId')
  @ApiBearerAuth()
  @Roles(Role.ADMIN, Role.FINANCE)
  @ApiOperation({ summary: "Admin: a specific user's referral code, referrals and payout summary" })
  userReferrals(@Param('userId', ParseUUIDPipe) userId: string) {
    return this.service.myReferrals(userId);
  }

  @Get('summary')
  @ApiBearerAuth()
  @Roles(Role.ADMIN, Role.FINANCE)
  @ApiOperation({ summary: 'Admin: referral portfolio summary + outstanding liability' })
  summary() {
    return this.service.summary();
  }

  @Get('rules')
  @ApiBearerAuth()
  @Roles(Role.ADMIN, Role.FINANCE)
  @ApiOperation({ summary: 'Admin: reward rules (CAC config)' })
  rules() {
    return this.service.listRules();
  }

  @Put('rules')
  @ApiBearerAuth()
  @Roles(Role.ADMIN, Role.FINANCE)
  @ApiOperation({ summary: 'Admin: create/update a reward rule' })
  upsertRule(@Body() dto: UpsertRewardRuleDto) {
    return this.service.upsertRule(dto as any);
  }

  @Get()
  @ApiBearerAuth()
  @Roles(Role.ADMIN, Role.FINANCE)
  @ApiOperation({ summary: 'Admin: all referrals (filter: status, referrerType, referredType)' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'referrerType', required: false })
  @ApiQuery({ name: 'referredType', required: false })
  list(
    @Query('status') status?: string,
    @Query('referrerType') referrerType?: string,
    @Query('referredType') referredType?: string,
  ) {
    return this.service.listReferrals({ status, referrerType, referredType });
  }

  @Post(':id/reject')
  @ApiBearerAuth()
  @Roles(Role.ADMIN, Role.FINANCE)
  @ApiOperation({ summary: 'Admin: flag/reject a referral (fraud); cannot reject a paid one' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectReferralDto,
    @CurrentUser('id') adminId: string,
  ) {
    return this.service.rejectReferral(id, adminId, dto.note, dto.fraud ?? false);
  }

  @Post(':id/clawback')
  @ApiBearerAuth()
  @Roles(Role.ADMIN, Role.FINANCE)
  @ApiOperation({ summary: 'Admin: claw back a PAID referral (fraud/self-referral only) — flags it for recovery' })
  clawback(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ClawbackReferralDto,
    @CurrentUser('id') adminId: string,
  ) {
    return this.service.clawbackReferral(id, adminId, dto.reason);
  }

  @Patch(':id')
  @ApiBearerAuth()
  @Roles(Role.ADMIN, Role.FINANCE)
  @ApiOperation({ summary: 'Admin: manually adjust a referral reward amount (audited)' })
  adjust(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdjustReferralDto,
    @CurrentUser('id') adminId: string,
  ) {
    return this.service.adjustReferral(id, adminId, dto.rewardAmount, dto.note);
  }

  @Post('admin/reconcile-reward')
  @ApiBearerAuth()
  @Roles(Role.ADMIN)
  @ApiOperation({
    summary:
      'Admin: bulk-correct referrals frozen at a wrong reward value (e.g. 1000→500). ' +
      'Defaults to rep/sales_rep referrers; includes already-paid records. Audited.',
  })
  reconcileReward(
    @Body() dto: ReconcileRewardDto,
    @CurrentUser('id') adminId: string,
  ) {
    return this.service.reconcileRewardValue(adminId, {
      fromValue: dto.fromValue,
      toValue: dto.toValue,
      referrerTypes: dto.referrerTypes,
      note: dto.note,
    });
  }
}
