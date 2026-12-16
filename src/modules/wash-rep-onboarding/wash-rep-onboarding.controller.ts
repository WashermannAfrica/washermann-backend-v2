import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Request,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '../../common/enums/roles.enum';
import { AllowWithoutOnboarding } from '../../common/decorators/allow-without-onboarding.decorator';
import { WashRepOnboardingService } from './wash-rep-onboarding.service';
import {
  UpdateGuarantorDto,
  UpdateNinDto,
  UpdateProfileImageDto,
} from './dto/onboarding.dto';
import {
  CreateWashRepQuestionDto,
  CreateWashRepTutorialStepDto,
  SubmitWashRepAssessmentDto,
  UpdateWashRepQuestionDto,
  UpdateWashRepTutorialStepDto,
} from './dto/content.dto';

type AuthedReq = { user: { sub: string } };

@ApiTags('Wash Rep Onboarding')
@AllowWithoutOnboarding() // the onboarding flow itself must be reachable before completion
@Controller('wash-rep/onboarding')
export class WashRepOnboardingController {
  constructor(private readonly service: WashRepOnboardingService) {}

  // ─── Progress + data collection (rep) ────────────────────────────────────

  @Get()
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Get my onboarding progress' })
  get(@Request() req: AuthedReq) {
    return this.service.getProgress(req.user.sub);
  }

  @Patch('profile')
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Save profile photo' })
  profile(@Body() dto: UpdateProfileImageDto, @Request() req: AuthedReq) {
    return this.service.setProfileImage(req.user.sub, dto.profileImageUrl);
  }

  @Patch('nin')
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Save NIN details' })
  nin(@Body() dto: UpdateNinDto, @Request() req: AuthedReq) {
    return this.service.setNin(req.user.sub, dto.ninNumber, dto.ninImageUrl);
  }

  @Patch('guarantor')
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Save guarantor details' })
  guarantor(@Body() dto: UpdateGuarantorDto, @Request() req: AuthedReq) {
    return this.service.setGuarantor(req.user.sub, dto);
  }

  // ─── Learn the ropes + quiz (rep) ────────────────────────────────────────

  @Get('tutorial')
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Wash Rep onboarding tutorial steps' })
  tutorial() {
    return this.service.getTutorial();
  }

  @Post('learn/complete')
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Mark the tutorial as read' })
  completeLearn(@Request() req: AuthedReq) {
    return this.service.markLearnComplete(req.user.sub);
  }

  @Post('policies/complete')
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Mark policies accepted (after the consent API accept)' })
  completePolicies(@Request() req: AuthedReq) {
    return this.service.markPoliciesComplete(req.user.sub);
  }

  @Get('assessment')
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Quiz questions (no answers)' })
  assessment() {
    return this.service.getAssessment();
  }

  @Post('assessment/submit')
  @Roles(Role.REP)
  @ApiOperation({ summary: 'Submit the quiz (retakeable; 70% to pass)' })
  submit(@Body() dto: SubmitWashRepAssessmentDto, @Request() req: AuthedReq) {
    return this.service.submitAssessment(req.user.sub, dto);
  }

  // ─── Admin: tutorial content ─────────────────────────────────────────────

  @Get('admin/tutorial-steps')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: list Wash Rep tutorial steps' })
  adminListTutorial() {
    return this.service.adminListTutorial();
  }

  @Post('admin/tutorial-steps')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: create a Wash Rep tutorial step' })
  adminCreateTutorial(@Body() dto: CreateWashRepTutorialStepDto) {
    return this.service.adminCreateTutorial(dto);
  }

  @Patch('admin/tutorial-steps/:id')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: update a Wash Rep tutorial step' })
  adminUpdateTutorial(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWashRepTutorialStepDto,
  ) {
    return this.service.adminUpdateTutorial(id, dto);
  }

  @Delete('admin/tutorial-steps/:id')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: delete a Wash Rep tutorial step' })
  adminDeleteTutorial(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.adminDeleteTutorial(id);
  }

  // ─── Admin: assessment content ───────────────────────────────────────────

  @Get('admin/questions')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: list Wash Rep quiz questions' })
  adminListQuestions() {
    return this.service.adminListQuestions();
  }

  @Post('admin/questions')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: create a Wash Rep quiz question' })
  adminCreateQuestion(@Body() dto: CreateWashRepQuestionDto) {
    return this.service.adminCreateQuestion(dto);
  }

  @Patch('admin/questions/:id')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: update a Wash Rep quiz question' })
  adminUpdateQuestion(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWashRepQuestionDto,
  ) {
    return this.service.adminUpdateQuestion(id, dto);
  }

  @Delete('admin/questions/:id')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: delete a Wash Rep quiz question' })
  adminDeleteQuestion(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.adminDeleteQuestion(id);
  }
}
