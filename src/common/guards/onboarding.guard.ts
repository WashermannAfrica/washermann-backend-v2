import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { WashRepOnboarding } from '../../database/entities/wash-rep-onboarding.entity';
import { Role } from '../enums/roles.enum';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { ALLOW_WITHOUT_ONBOARDING_KEY } from '../decorators/allow-without-onboarding.decorator';

/**
 * Roles that must finish wash-rep onboarding before they may use the platform.
 * Only wash reps go through this flow; every other role is unaffected.
 */
const GATED_ROLES: Role[] = [Role.REP];

/**
 * Server-side counterpart to the mobile onboarding gate. Being authenticated is
 * NOT enough for a wash rep — until their onboarding is complete, every request
 * is rejected except the ones explicitly allowed (the onboarding flow, auth,
 * consent and uploads) via {@link AllowWithoutOnboarding} or {@link Public}.
 *
 * Registered as a global guard AFTER JwtAuthGuard so `req.user` is populated;
 * for a protected route the auth guard has already rejected a missing/invalid
 * token by the time this runs.
 */
@Injectable()
export class OnboardingGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @InjectRepository(WashRepOnboarding)
    private readonly onboardingRepo: Repository<WashRepOnboarding>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const skip = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip) return true;

    const allowed = this.reflector.getAllAndOverride<boolean>(
      ALLOW_WITHOUT_ONBOARDING_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (allowed) return true;

    const { user } = context.switchToHttp().getRequest();
    // No user → public route, or JwtAuthGuard will already have rejected it.
    if (!user) return true;

    const roles: string[] = user.roles ?? [];
    // Admins bypass platform checks; only non-admin wash reps are gated.
    if (roles.includes(Role.ADMIN)) return true;
    const isGated = GATED_ROLES.some((r) => roles.includes(r));
    if (!isGated) return true;

    const row = await this.onboardingRepo.findOne({
      where: { userId: user.id },
      select: { id: true, completedAt: true },
    });
    if (row?.completedAt) return true;

    throw new ForbiddenException({
      success: false,
      message: 'Complete your onboarding to continue.',
      error: 'ONBOARDING_INCOMPLETE',
    });
  }
}
