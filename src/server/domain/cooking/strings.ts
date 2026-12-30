/**
 * Localized labels for the interactive cooking mode surface (PRD section 8,
 * "Interactive Cooking Mode"). Both supported locales define every key;
 * TypeScript enforces the shared shape so a missing Persian string fails
 * compilation. Persian strings render right-to-left via the page's `dir`.
 */
import type { LocaleCode } from '../../i18n/locale.ts';

export interface CookingStrings {
  brand: string;
  documentTitle: string;
  backToRecipe: string;
  navigationLabel: string;
  progressLabel: string;
  progressValue: string;
  stepHeading: string;
  stepCounter: string;
  duration: string;
  tipHeading: string;
  safetyHeading: string;
  previousStep: string;
  nextStep: string;
  finishCooking: string;
  completedLabel: string;
  ingredientsHeading: string;
  ingredientChecklistLabel: string;
  optional: string;
  timerHeading: string;
  timerLabel: string;
  timerStart: string;
  timerStartLabel: string;
  timerPause: string;
  timerPauseLabel: string;
  timerResume: string;
  timerResumeLabel: string;
  timerReset: string;
  timerResetLabel: string;
  timerDone: string;
  timersFinished: string;
  noSteps: string;
  minutesShort: string;
}

export const COOKING_STRINGS: Readonly<Record<LocaleCode, CookingStrings>> =
  Object.freeze({
    en: Object.freeze({
      brand: 'Cookella',
      documentTitle: 'Cooking mode',
      backToRecipe: 'Back to recipe',
      navigationLabel: 'Cooking step navigation',
      progressLabel: 'Recipe progress',
      progressValue: '{percent}% complete',
      stepHeading: 'Step {number}',
      stepCounter: 'Step {current} of {total}',
      duration: 'About {minutes} minutes',
      tipHeading: 'Tip',
      safetyHeading: 'Safety note',
      previousStep: 'Previous step',
      nextStep: 'Next step',
      finishCooking: 'Finish cooking',
      completedLabel: 'Cooking complete',
      ingredientsHeading: 'Ingredients',
      ingredientChecklistLabel: 'Ingredient checklist',
      optional: 'optional',
      timerHeading: 'Step timer',
      timerLabel: 'Timer for step {number}',
      timerStart: 'Start timer',
      timerStartLabel: 'Start timer for step {number}',
      timerPause: 'Pause timer',
      timerPauseLabel: 'Pause timer for step {number}',
      timerResume: 'Resume timer',
      timerResumeLabel: 'Resume timer for step {number}',
      timerReset: 'Reset timer',
      timerResetLabel: 'Reset timer for step {number}',
      timerDone: 'Timer finished',
      timersFinished: 'Timer finished for step {number}',
      noSteps: 'This recipe has no cooking steps yet.',
      minutesShort: '{minutes} min',
    }),
    fa: Object.freeze({
      brand: 'کوکلا',
      documentTitle: 'حالت آشپزی',
      backToRecipe: 'بازگشت به دستور پخت',
      navigationLabel: 'پیمایش مراحل آشپزی',
      progressLabel: 'پیشرفت دستور پخت',
      progressValue: '{percent}٪ کامل شده',
      stepHeading: 'مرحله {number}',
      stepCounter: 'مرحله {current} از {total}',
      duration: 'حدود {minutes} دقیقه',
      tipHeading: 'نکته',
      safetyHeading: 'نکته ایمنی',
      previousStep: 'مرحله قبلی',
      nextStep: 'مرحله بعدی',
      finishCooking: 'پایان آشپزی',
      completedLabel: 'آشپزی کامل شد',
      ingredientsHeading: 'مواد اولیه',
      ingredientChecklistLabel: 'فهرست موارد مواد اولیه',
      optional: 'اختیاری',
      timerHeading: 'زمان‌سنج مرحله',
      timerLabel: 'زمان‌سنج مرحله {number}',
      timerStart: 'شروع زمان‌سنج',
      timerStartLabel: 'شروع زمان‌سنج مرحله {number}',
      timerPause: 'توقف زمان‌سنج',
      timerPauseLabel: 'توقف زمان‌سنج مرحله {number}',
      timerResume: 'ادامه زمان‌سنج',
      timerResumeLabel: 'ادامه زمان‌سنج مرحله {number}',
      timerReset: 'بازنشانی زمان‌سنج',
      timerResetLabel: 'بازنشانی زمان‌سنج مرحله {number}',
      timerDone: 'زمان‌سنج پایان یافت',
      timersFinished: 'زمان‌سنج مرحله {number} پایان یافت',
      noSteps: 'این دستور پخت هنوز مرحله‌ای ندارد.',
      minutesShort: '{minutes} دقیقه',
    }),
  });

/** Returns the dictionary for a raw locale, falling back to English. */
export function getCookingStrings(locale: unknown): CookingStrings {
  return locale === 'fa' ? COOKING_STRINGS.fa : COOKING_STRINGS.en;
}

/** Replaces `{name}` placeholders in a localized template. */
export function formatCookingMessage(
  template: string,
  values: Readonly<Record<string, string | number>> = {},
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key)
      ? String(values[key])
      : match,
  );
}
