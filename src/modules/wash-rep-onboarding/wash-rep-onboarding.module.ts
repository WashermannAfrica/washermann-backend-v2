import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { WashRepOnboarding } from '../../database/entities/wash-rep-onboarding.entity';
import { TutorialStep } from '../../database/entities/tutorial-step.entity';
import { AssessmentQuestion } from '../../database/entities/assessment-question.entity';
import { AssessmentAttempt } from '../../database/entities/assessment-attempt.entity';
import { WashRepOnboardingController } from './wash-rep-onboarding.controller';
import { WashRepOnboardingService } from './wash-rep-onboarding.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      WashRepOnboarding,
      TutorialStep,
      AssessmentQuestion,
      AssessmentAttempt,
    ]),
  ],
  controllers: [WashRepOnboardingController],
  providers: [WashRepOnboardingService],
})
export class WashRepOnboardingModule {}
