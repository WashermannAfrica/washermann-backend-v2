import { SetMetadata } from '@nestjs/common';

export const ALLOW_WITHOUT_ONBOARDING_KEY = 'allowWithoutOnboarding';

/**
 * Opt a route (or whole controller) out of the {@link OnboardingGuard}, so a
 * wash rep can call it before finishing onboarding. Use it for the onboarding
 * flow itself (steps, content, consent, uploads) and for auth. Everything a
 * gated rep is NOT explicitly allowed to hit stays blocked until onboarding
 * is complete.
 */
export const AllowWithoutOnboarding = () =>
  SetMetadata(ALLOW_WITHOUT_ONBOARDING_KEY, true);
