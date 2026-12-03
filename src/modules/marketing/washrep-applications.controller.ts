import {
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { MarketingService } from './marketing.service';
import { CreateWashRepApplicationDto } from './dto/create-wash-rep-application.dto';
import { UpdateWashRepApplicationStatusDto } from './dto/update-wash-rep-application-status.dto';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '../../common/enums/roles.enum';

/**
 * Dedicated Wash Rep application endpoints.
 *
 * Submission is public (mobile app + marketing site); listing and review are
 * admin-only. Backed by the same WashRepApplication store as the legacy
 * `/marketing/wash-rep-applications` routes, which remain for the website.
 */
@ApiTags('Wash Rep Applications')
@Controller('washrep-applications')
export class WashRepApplicationsController {
  constructor(private readonly marketingService: MarketingService) {}

  @Post()
  @Public()
  @ApiOperation({ summary: 'Submit a Wash Rep application (public)' })
  apply(@Body() dto: CreateWashRepApplicationDto) {
    return this.marketingService.applyWashRep(dto);
  }

  @Get('status')
  @Public()
  @ApiOperation({
    summary: "Latest application status for an email/phone (applicant's own status screen)",
  })
  @ApiQuery({ name: 'identifier', required: true, type: String })
  async status(@Query('identifier') identifier?: string) {
    const data = await this.marketingService.findWashRepApplicationByIdentifier(
      (identifier ?? '').trim(),
    );
    return { data };
  }

  @Get()
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'List Wash Rep applications (admin)' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  list(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
  ) {
    return this.marketingService.listWashRepApplications({ page, limit });
  }

  @Patch(':id/status')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Update a Wash Rep application status (admin)' })
  setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWashRepApplicationStatusDto,
  ) {
    return this.marketingService.setWashRepApplicationStatus(id, dto.status);
  }
}
