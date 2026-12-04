import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { WashRepOnboarding } from '../../database/entities/wash-rep-onboarding.entity';
import { TutorialStep } from '../../database/entities/tutorial-step.entity';
import { AssessmentQuestion } from '../../database/entities/assessment-question.entity';
import { AssessmentAttempt } from '../../database/entities/assessment-attempt.entity';
import {
  CreateWashRepQuestionDto,
  CreateWashRepTutorialStepDto,
  SubmitWashRepAssessmentDto,
  UpdateWashRepQuestionDto,
  UpdateWashRepTutorialStepDto,
} from './dto/content.dto';

const AUDIENCE = 'wash_rep';
const PASS_MARK_PCT = 70;

@Injectable()
export class WashRepOnboardingService {
  constructor(
    @InjectRepository(WashRepOnboarding)
    private readonly repo: Repository<WashRepOnboarding>,
    @InjectRepository(TutorialStep)
    private readonly steps: Repository<TutorialStep>,
    @InjectRepository(AssessmentQuestion)
    private readonly questions: Repository<AssessmentQuestion>,
    @InjectRepository(AssessmentAttempt)
    private readonly attempts: Repository<AssessmentAttempt>,
  ) {}

  // ─── Progress + collected data ───────────────────────────────────────────

  private async getOrCreate(userId: string): Promise<WashRepOnboarding> {
    let row = await this.repo.findOne({ where: { userId } });
    if (!row) {
      row = this.repo.create({ userId });
      await this.repo.save(row);
    }
    return row;
  }

  async getProgress(userId: string) {
    return { data: this.toView(await this.getOrCreate(userId)) };
  }

  async setProfileImage(userId: string, url: string) {
    const o = await this.getOrCreate(userId);
    o.profileImageUrl = url;
    return { data: this.toView(await this.save(o)) };
  }

  async setNin(userId: string, ninNumber: string, ninImageUrl?: string) {
    const o = await this.getOrCreate(userId);
    o.ninNumber = ninNumber.trim();
    if (ninImageUrl) o.ninImageUrl = ninImageUrl;
    return { data: this.toView(await this.save(o)) };
  }

  async setGuarantor(userId: string, dto: {
    name: string; phone: string; occupation: string; relationship: string;
  }) {
    const o = await this.getOrCreate(userId);
    o.guarantorName = dto.name.trim();
    o.guarantorPhone = dto.phone.trim();
    o.guarantorOccupation = dto.occupation.trim();
    o.guarantorRelationship = dto.relationship.trim();
    return { data: this.toView(await this.save(o)) };
  }

  async markLearnComplete(userId: string) {
    const o = await this.getOrCreate(userId);
    if (!o.learnCompletedAt) o.learnCompletedAt = new Date();
    return { data: this.toView(await this.save(o)) };
  }

  /** Called after the rep accepts all required policies via the consent API. */
  async markPoliciesComplete(userId: string) {
    const o = await this.getOrCreate(userId);
    if (!o.policiesCompletedAt) o.policiesCompletedAt = new Date();
    return { data: this.toView(await this.save(o)) };
  }

  /** Persist + stamp completedAt once every step is done. */
  private async save(o: WashRepOnboarding): Promise<WashRepOnboarding> {
    const allDone = !!o.profileImageUrl && !!o.ninNumber && !!o.guarantorName &&
      !!o.learnCompletedAt && !!o.quizPassedAt && !!o.policiesCompletedAt;
    if (allDone && !o.completedAt) o.completedAt = new Date();
    return this.repo.save(o);
  }

  private toView(o: WashRepOnboarding) {
    return {
      profile: { done: !!o.profileImageUrl, imageUrl: o.profileImageUrl },
      nin: { done: !!o.ninNumber, number: o.ninNumber, imageUrl: o.ninImageUrl },
      guarantor: {
        done: !!o.guarantorName,
        name: o.guarantorName,
        phone: o.guarantorPhone,
        occupation: o.guarantorOccupation,
        relationship: o.guarantorRelationship,
      },
      learn: { done: !!o.learnCompletedAt },
      quiz: { done: !!o.quizPassedAt },
      policies: { done: !!o.policiesCompletedAt },
      completedAt: o.completedAt,
    };
  }

  // ─── Rep-facing: tutorial + quiz ─────────────────────────────────────────

  getTutorial() {
    return this.steps.find({
      where: { active: true, audience: AUDIENCE },
      order: { orderIndex: 'ASC' },
    });
  }

  async getAssessment() {
    const qs = await this.questions.find({
      where: { active: true, audience: AUDIENCE },
      order: { createdAt: 'ASC' },
    });
    return {
      passMark: PASS_MARK_PCT,
      questions: qs.map((q) => ({ id: q.id, prompt: q.prompt, options: q.options })),
    };
  }

  async submitAssessment(userId: string, dto: SubmitWashRepAssessmentDto) {
    const qs = await this.questions.find({ where: { active: true, audience: AUDIENCE } });
    if (qs.length === 0) throw new BadRequestException('No assessment is configured');

    const answers = dto.answers ?? {};
    const score = qs.reduce((acc, q) => (answers[q.id] === q.correctIndex ? acc + 1 : acc), 0);
    const total = qs.length;
    const scorePct = Math.round((score / total) * 10000) / 100;
    const passed = scorePct >= PASS_MARK_PCT;

    await this.attempts.save(
      this.attempts.create({ salesRepUserId: userId, score, totalQuestions: total, scorePct, passed, answers }),
    );

    if (passed) {
      const o = await this.getOrCreate(userId);
      if (!o.quizPassedAt) {
        o.quizPassedAt = new Date();
        await this.save(o);
      }
    }

    return { passed, scorePct, score, total, passMark: PASS_MARK_PCT };
  }

  // ─── Admin: wash-rep tutorial content ────────────────────────────────────

  adminListTutorial() {
    return this.steps.find({
      where: { audience: AUDIENCE },
      order: { orderIndex: 'ASC', createdAt: 'ASC' },
    });
  }

  adminCreateTutorial(dto: CreateWashRepTutorialStepDto) {
    return this.steps.save(
      this.steps.create({
        orderIndex: dto.orderIndex ?? 0,
        title: dto.title,
        body: dto.body,
        active: dto.active ?? true,
        audience: AUDIENCE,
      }),
    );
  }

  async adminUpdateTutorial(id: string, dto: UpdateWashRepTutorialStepDto) {
    const step = await this.steps.findOne({ where: { id, audience: AUDIENCE } });
    if (!step) throw new NotFoundException('Tutorial step not found');
    Object.assign(step, dto);
    return this.steps.save(step);
  }

  async adminDeleteTutorial(id: string) {
    const step = await this.steps.findOne({ where: { id, audience: AUDIENCE } });
    if (!step) throw new NotFoundException('Tutorial step not found');
    await this.steps.remove(step);
    return { deleted: true };
  }

  // ─── Admin: wash-rep assessment content ──────────────────────────────────

  adminListQuestions() {
    return this.questions.find({
      where: { audience: AUDIENCE },
      order: { createdAt: 'ASC' },
    });
  }

  adminCreateQuestion(dto: CreateWashRepQuestionDto) {
    return this.questions.save(
      this.questions.create({
        prompt: dto.prompt,
        options: dto.options,
        correctIndex: dto.correctIndex,
        active: dto.active ?? true,
        audience: AUDIENCE,
      }),
    );
  }

  async adminUpdateQuestion(id: string, dto: UpdateWashRepQuestionDto) {
    const q = await this.questions.findOne({ where: { id, audience: AUDIENCE } });
    if (!q) throw new NotFoundException('Question not found');
    Object.assign(q, dto);
    return this.questions.save(q);
  }

  async adminDeleteQuestion(id: string) {
    const q = await this.questions.findOne({ where: { id, audience: AUDIENCE } });
    if (!q) throw new NotFoundException('Question not found');
    await this.questions.remove(q);
    return { deleted: true };
  }
}
