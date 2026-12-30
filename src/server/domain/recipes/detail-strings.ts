/**
 * Localized UI dictionary for the public recipe detail page
 * (`/[locale]/recipes/[slug]`). Every key is defined in both English and
 * Persian; TypeScript enforces key parity so a missing translation fails
 * compilation. Recipe content labels (difficulty, allergens, nutrients, times,
 * ratings dimensions, attribution and last-reviewed) come from the recipe
 * view-model dictionary, and ingredient-list chrome from its own dictionary.
 */
import { resolveLocaleCode, type LocaleCode } from '../../i18n/locale.ts';

export const RECIPE_DETAIL_MESSAGE_KEYS = [
  'document.titleSuffix',
  'breadcrumb.recipes',
  'section.about',
  'section.culturalBackground',
  'section.ingredients',
  'section.steps',
  'section.nutrition',
  'section.ratings',
  'section.tags',
  'section.allergens',
  'origin.label',
  'category.label',
  'difficulty.label',
  'times.label',
  'allergen.intro',
  'allergen.disclaimer',
  'allergen.heading',
  'step.duration',
  'step.tip',
  'step.safety',
  'steps.empty',
  'steps.label',
  'nutrition.perServing',
  'nutrition.total',
  'rating.outOf',
  'rating.countOne',
  'rating.countMany',
  'rating.none',
  'rating.foodHeading',
  'rating.tutorialHeading',
  'rating.distributionLabel',
  'premium.badge',
  'cookingMode.cta',
  'cookingMode.hint',
  'source.attributionLabel',
  'reviewed.label',
  'description.fallback',
] as const;

export type RecipeDetailMessageKey =
  (typeof RECIPE_DETAIL_MESSAGE_KEYS)[number];

export type RecipeDetailStrings = Readonly<
  Record<RecipeDetailMessageKey, string>
>;

const EN: RecipeDetailStrings = Object.freeze({
  'document.titleSuffix': 'Recipe',
  'breadcrumb.recipes': 'All recipes',
  'section.about': 'About this recipe',
  'section.culturalBackground': 'Cultural background',
  'section.ingredients': 'Ingredients',
  'section.steps': 'Method',
  'section.nutrition': 'Nutrition',
  'section.ratings': 'Ratings and reviews',
  'section.tags': 'Tags',
  'section.allergens': 'Allergen information',
  'origin.label': 'Origin',
  'category.label': 'Category',
  'difficulty.label': 'Difficulty',
  'times.label': 'Timing',
  'allergen.intro': 'This recipe contains the following allergens:',
  'allergen.disclaimer':
    'Always check ingredient labels and tell guests about allergens. Brands and suppliers vary.',
  'allergen.heading': 'Allergen warning',
  'step.duration': '{minutes} min',
  'step.tip': 'Tip',
  'step.safety': 'Safety note',
  'steps.empty': 'No method steps have been published for this recipe yet.',
  'steps.label': 'Recipe method',
  'nutrition.perServing': 'Per serving',
  'nutrition.total': 'Total for {servings} servings',
  'rating.outOf': 'out of 5',
  'rating.countOne': '1 rating',
  'rating.countMany': '{count} ratings',
  'rating.none': 'No ratings yet',
  'rating.foodHeading': 'Food rating',
  'rating.tutorialHeading': 'Tutorial rating',
  'rating.distributionLabel': '{count} rated {stars} stars',
  'premium.badge': 'Premium',
  'cookingMode.cta': 'Start cooking mode',
  'cookingMode.hint': 'Step-by-step mode with timers and an ingredient checklist.',
  'source.attributionLabel': 'Attribution',
  'reviewed.label': 'Last reviewed',
  'description.fallback': 'No description is available for this recipe yet.',
});

const FA: RecipeDetailStrings = Object.freeze({
  'document.titleSuffix': 'دستور پخت',
  'breadcrumb.recipes': 'همه دستورهای پخت',
  'section.about': 'درباره این دستور پخت',
  'section.culturalBackground': 'پیشینه فرهنگی',
  'section.ingredients': 'مواد اولیه',
  'section.steps': 'روش تهیه',
  'section.nutrition': 'ارزش غذایی',
  'section.ratings': 'امتیازها و نظرها',
  'section.tags': 'برچسب‌ها',
  'section.allergens': 'اطلاعات آلرژن‌ها',
  'origin.label': 'خاستگاه',
  'category.label': 'دسته‌بندی',
  'difficulty.label': 'سطح دشواری',
  'times.label': 'زمان‌ها',
  'allergen.intro': 'این دستور پخت حاوی آلرژن‌های زیر است:',
  'allergen.disclaimer':
    'همیشه برچسب مواد اولیه را بررسی کنید و مهمانان را از آلرژن‌ها آگاه سازید. برندها و تأمین‌کنندگان متفاوت‌اند.',
  'allergen.heading': 'هشدار آلرژن',
  'step.duration': '{minutes} دقیقه',
  'step.tip': 'نکته',
  'step.safety': 'نکته ایمنی',
  'steps.empty': 'هنوز مرحله‌ای برای روش تهیه این دستور پخت منتشر نشده است.',
  'steps.label': 'روش تهیه دستور پخت',
  'nutrition.perServing': 'به ازای هر نفر',
  'nutrition.total': 'مجموع برای {servings} نفر',
  'rating.outOf': 'از ۵',
  'rating.countOne': '۱ امتیاز',
  'rating.countMany': '{count} امتیاز',
  'rating.none': 'هنوز امتیازی ثبت نشده است',
  'rating.foodHeading': 'امتیاز غذا',
  'rating.tutorialHeading': 'امتیاز آموزش',
  'rating.distributionLabel': '{count} نفر امتیاز {stars} داده‌اند',
  'premium.badge': 'ویژه',
  'cookingMode.cta': 'شروع حالت پخت',
  'cookingMode.hint': 'حالت مرحله‌به‌مرحله با زمان‌سنج و فهرست بررسی مواد اولیه.',
  'source.attributionLabel': 'انتساب منبع',
  'reviewed.label': 'آخرین بازبینی',
  'description.fallback': 'هنوز توضیحی برای این دستور پخت موجود نیست.',
});

/** Bilingual dictionary. Both locales define every key. */
export const RECIPE_DETAIL_DICTIONARY: Readonly<
  Record<LocaleCode, RecipeDetailStrings>
> = Object.freeze({ en: EN, fa: FA });

/** Returns the full string table for a locale (unknown input -> English). */
export function getRecipeDetailStrings(locale: unknown): RecipeDetailStrings {
  return RECIPE_DETAIL_DICTIONARY[resolveLocaleCode(locale)];
}

/** Values accepted for `{placeholder}` substitution. */
export type RecipeDetailMessageVars = Readonly<
  Record<string, string | number | undefined | null>
>;

/** Replaces `{name}` tokens with supplied variables; unknown tokens remain. */
export function formatRecipeDetailMessage(
  template: string,
  vars: RecipeDetailMessageVars = {},
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const value = vars[name];
    if (value === undefined || value === null) return match;
    return String(value);
  });
}

/** Localized message for `key`, with optional placeholder substitution. */
export function tRecipeDetail(
  locale: unknown,
  key: RecipeDetailMessageKey,
  vars: RecipeDetailMessageVars = {},
): string {
  const strings = getRecipeDetailStrings(locale);
  const template = (RECIPE_DETAIL_MESSAGE_KEYS as readonly string[]).includes(key)
    ? strings[key]
    : '';
  return formatRecipeDetailMessage(template, vars);
}
