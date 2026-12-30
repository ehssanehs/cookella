/**
 * Typed recipe detail view-model (PRD section 5 "Recipe Content Model and
 * Detail Pages", referred to as section 4.1 in the delivery plan; also
 * PRD sections 13.2, 21 and 22).
 *
 * `buildRecipeViewModel` turns already-loaded recipe data into a single,
 * fully-localized, immutable `RecipeViewModel` covering:
 *
 *   - localized names (primary title plus both stored translations),
 *   - origin country and region,
 *   - category, description and cultural background,
 *   - prep / cook / total times, difficulty and servings,
 *   - per-serving nutrition that scales linearly with the selected servings,
 *   - dietary flags and allergens whose labels resolve to dictionary keys,
 *   - localized tags,
 *   - independent food and tutorial rating summaries (average, count and
 *     1-5 star distribution),
 *   - source attribution.
 *
 * The builder is pure: it imports no database, filesystem or clock, never
 * mutates its input and returns a frozen object. Callers (page loaders or
 * tests) inject plain data; only the locale date formatter uses the
 * deterministic built-in `Intl` APIs with UTC.
 *
 * Nutrition basis: stored values are treated as *per serving* by default.
 * When a source stores values for the whole recipe at its base serving count,
 * pass `nutritionBasis: 'per_recipe'` and the builder divides by the base
 * servings first. In both cases `nutrition.perServing` stays constant while
 * `nutrition.total` scales linearly with the selected serving count.
 */
import {
  formatDate,
  getDirection,
  resolveLocaleCode,
  type LocaleCode,
  type TextDirection,
} from '../../i18n/locale.ts';

/* -------------------------------------------------------------------------- */
/* Localized dictionary                                                       */
/* -------------------------------------------------------------------------- */

/** Every localized string key used by the recipe view-model. */
export const RECIPE_VIEW_MESSAGE_KEYS = [
  'difficulty.easy',
  'difficulty.medium',
  'difficulty.hard',
  'dietary.vegetarian',
  'dietary.vegan',
  'dietary.gluten-free',
  'dietary.dairy-free',
  'dietary.high-protein',
  'dietary.nut-free',
  'dietary.low-carb',
  'dietary.low-fat',
  'dietary.halal',
  'dietary.kosher',
  'dietary.pescatarian',
  'dietary.unknown',
  'allergen.milk',
  'allergen.egg',
  'allergen.gluten',
  'allergen.soy',
  'allergen.fish',
  'allergen.shellfish',
  'allergen.nuts',
  'allergen.peanuts',
  'allergen.sesame',
  'allergen.mustard',
  'allergen.celery',
  'allergen.sulphites',
  'allergen.unknown',
  'nutrition.calories',
  'nutrition.protein',
  'nutrition.carbs',
  'nutrition.fat',
  'nutrition.fiber',
  'nutrition.sugar',
  'nutrition.sodium',
  'nutrition.saturatedFat',
  'nutrition.cholesterol',
  'nutrition.other',
  'nutrition.accuracy.estimated',
  'nutrition.accuracy.calculated',
  'nutrition.accuracy.verified',
  'time.prep',
  'time.cook',
  'time.total',
  'time.minutes',
  'servings.label',
  'rating.food',
  'rating.tutorial',
  'source.label',
  'source.attribution',
  'source.unknown',
  'reviewed.label',
] as const;

/** A recipe view-model dictionary key. */
export type RecipeViewMessageKey = (typeof RECIPE_VIEW_MESSAGE_KEYS)[number];

/** The full string table for one locale. */
export type RecipeViewStrings = Readonly<Record<RecipeViewMessageKey, string>>;

const EN: RecipeViewStrings = Object.freeze({
  'difficulty.easy': 'Easy',
  'difficulty.medium': 'Medium',
  'difficulty.hard': 'Hard',
  'dietary.vegetarian': 'Vegetarian',
  'dietary.vegan': 'Vegan',
  'dietary.gluten-free': 'Gluten-free',
  'dietary.dairy-free': 'Dairy-free',
  'dietary.high-protein': 'High-protein',
  'dietary.nut-free': 'Nut-free',
  'dietary.low-carb': 'Low-carb',
  'dietary.low-fat': 'Low-fat',
  'dietary.halal': 'Halal',
  'dietary.kosher': 'Kosher',
  'dietary.pescatarian': 'Pescatarian',
  'dietary.unknown': 'Other dietary label',
  'allergen.milk': 'Milk',
  'allergen.egg': 'Egg',
  'allergen.gluten': 'Gluten',
  'allergen.soy': 'Soy',
  'allergen.fish': 'Fish',
  'allergen.shellfish': 'Shellfish',
  'allergen.nuts': 'Nuts',
  'allergen.peanuts': 'Peanuts',
  'allergen.sesame': 'Sesame',
  'allergen.mustard': 'Mustard',
  'allergen.celery': 'Celery',
  'allergen.sulphites': 'Sulphites',
  'allergen.unknown': 'Other allergen',
  'nutrition.calories': 'Calories',
  'nutrition.protein': 'Protein',
  'nutrition.carbs': 'Carbohydrates',
  'nutrition.fat': 'Fat',
  'nutrition.fiber': 'Fiber',
  'nutrition.sugar': 'Sugar',
  'nutrition.sodium': 'Sodium',
  'nutrition.saturatedFat': 'Saturated fat',
  'nutrition.cholesterol': 'Cholesterol',
  'nutrition.other': 'Other nutrient',
  'nutrition.accuracy.estimated': 'Estimated values',
  'nutrition.accuracy.calculated': 'Calculated values',
  'nutrition.accuracy.verified': 'Verified values',
  'time.prep': 'Preparation time',
  'time.cook': 'Cooking time',
  'time.total': 'Total time',
  'time.minutes': '{minutes} min',
  'servings.label': 'Serves {servings}',
  'rating.food': 'Food rating',
  'rating.tutorial': 'Tutorial rating',
  'source.label': 'Source',
  'source.attribution': 'Source attribution',
  'source.unknown': 'Cookella community',
  'reviewed.label': 'Last reviewed',
});

const FA: RecipeViewStrings = Object.freeze({
  'difficulty.easy': 'آسان',
  'difficulty.medium': 'متوسط',
  'difficulty.hard': 'دشوار',
  'dietary.vegetarian': 'گیاهی',
  'dietary.vegan': 'وگان',
  'dietary.gluten-free': 'بدون گلوتن',
  'dietary.dairy-free': 'بدون لبنیات',
  'dietary.high-protein': 'پروتئین بالا',
  'dietary.nut-free': 'بدون مغزها',
  'dietary.low-carb': 'کم‌کربوهیدرات',
  'dietary.low-fat': 'کم‌چرب',
  'dietary.halal': 'حلال',
  'dietary.kosher': 'کوشر',
  'dietary.pescatarian': 'ماهی‌خوار',
  'dietary.unknown': 'برچسب رژیمی دیگر',
  'allergen.milk': 'شیر',
  'allergen.egg': 'تخم‌مرغ',
  'allergen.gluten': 'گلوتن',
  'allergen.soy': 'سویا',
  'allergen.fish': 'ماهی',
  'allergen.shellfish': 'صدف‌ها',
  'allergen.nuts': 'مغزها',
  'allergen.peanuts': 'بادام‌زمینی',
  'allergen.sesame': 'کنجد',
  'allergen.mustard': 'خردل',
  'allergen.celery': 'کرفس',
  'allergen.sulphites': 'سولفیت‌ها',
  'allergen.unknown': 'آلرژن دیگر',
  'nutrition.calories': 'کالری',
  'nutrition.protein': 'پروتئین',
  'nutrition.carbs': 'کربوهیدرات',
  'nutrition.fat': 'چربی',
  'nutrition.fiber': 'فیبر',
  'nutrition.sugar': 'قند',
  'nutrition.sodium': 'سدیم',
  'nutrition.saturatedFat': 'چربی اشباع‌شده',
  'nutrition.cholesterol': 'کلسترول',
  'nutrition.other': 'ماده مغذی دیگر',
  'nutrition.accuracy.estimated': 'مقادیر تقریبی',
  'nutrition.accuracy.calculated': 'مقادیر محاسبه‌شده',
  'nutrition.accuracy.verified': 'مقادیر تأییدشده',
  'time.prep': 'زمان آماده‌سازی',
  'time.cook': 'زمان پخت',
  'time.total': 'زمان کل',
  'time.minutes': '{minutes} دقیقه',
  'servings.label': 'برای {servings} نفر',
  'rating.food': 'امتیاز غذا',
  'rating.tutorial': 'امتیاز آموزش',
  'source.label': 'منبع',
  'source.attribution': 'انتساب منبع',
  'source.unknown': 'جامعه کوکلا',
  'reviewed.label': 'آخرین بازبینی',
});

/** Bilingual dictionary. Both locales define every key. */
export const RECIPE_VIEW_DICTIONARY: Readonly<
  Record<LocaleCode, RecipeViewStrings>
> = Object.freeze({ en: EN, fa: FA });

/** True when `key` is a known recipe view-model message key. */
export function isRecipeViewMessageKey(
  key: unknown,
): key is RecipeViewMessageKey {
  return (
    typeof key === 'string' &&
    (RECIPE_VIEW_MESSAGE_KEYS as readonly string[]).includes(key)
  );
}

/** Returns the full string table for a locale (unknown input -> English). */
export function getRecipeViewStrings(locale: unknown): RecipeViewStrings {
  return RECIPE_VIEW_DICTIONARY[resolveLocaleCode(locale)];
}

/** Values accepted for `{placeholder}` substitution. */
export type RecipeViewMessageVars = Readonly<
  Record<string, string | number | undefined | null>
>;

/**
 * Replaces `{name}` tokens with supplied variables. Unknown tokens are left
 * untouched so a missing variable never renders `undefined`.
 */
export function formatRecipeViewMessage(
  template: string,
  vars: RecipeViewMessageVars = {},
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const value = vars[name];
    if (value === undefined || value === null) return match;
    return String(value);
  });
}

/** Localized message for `key`, with optional placeholder substitution. */
export function tRecipeView(
  locale: unknown,
  key: RecipeViewMessageKey,
  vars: RecipeViewMessageVars = {},
): string {
  const strings = getRecipeViewStrings(locale);
  const template = isRecipeViewMessageKey(key) ? strings[key] : '';
  return formatRecipeViewMessage(template, vars);
}

/** A resolved localized label together with the dictionary key it came from. */
export interface RecipeViewLabel {
  readonly key: RecipeViewMessageKey;
  readonly label: string;
}

/** Resolves `key` to `{ key, label }` in the requested locale. */
export function resolveRecipeViewLabel(
  locale: unknown,
  key: RecipeViewMessageKey,
): RecipeViewLabel {
  const code = resolveLocaleCode(locale);
  return Object.freeze({
    key,
    label: isRecipeViewMessageKey(key)
      ? RECIPE_VIEW_DICTIONARY[code][key]
      : '',
  });
}

/* -------------------------------------------------------------------------- */
/* Codes, label-key maps and nutrient metadata                               */
/* -------------------------------------------------------------------------- */

/** Supported recipe difficulty codes, easiest first. */
export const DIFFICULTIES = ['easy', 'medium', 'hard'] as const;

export type Difficulty = (typeof DIFFICULTIES)[number];

/** Difficulty code -> dictionary key. */
export const DIFFICULTY_LABEL_KEYS: Readonly<
  Record<Difficulty, RecipeViewMessageKey>
> = Object.freeze({
  easy: 'difficulty.easy',
  medium: 'difficulty.medium',
  hard: 'difficulty.hard',
});

/** Known dietary flag codes. */
export const DIETARY_FLAG_CODES = [
  'vegetarian',
  'vegan',
  'gluten-free',
  'dairy-free',
  'high-protein',
  'nut-free',
  'low-carb',
  'low-fat',
  'halal',
  'kosher',
  'pescatarian',
] as const;

export type DietaryFlagCode = (typeof DIETARY_FLAG_CODES)[number];

/** Dietary flag code -> dictionary key. */
export const DIETARY_FLAG_LABEL_KEYS: Readonly<
  Record<DietaryFlagCode, RecipeViewMessageKey>
> = Object.freeze({
  vegetarian: 'dietary.vegetarian',
  vegan: 'dietary.vegan',
  'gluten-free': 'dietary.gluten-free',
  'dairy-free': 'dietary.dairy-free',
  'high-protein': 'dietary.high-protein',
  'nut-free': 'dietary.nut-free',
  'low-carb': 'dietary.low-carb',
  'low-fat': 'dietary.low-fat',
  halal: 'dietary.halal',
  kosher: 'dietary.kosher',
  pescatarian: 'dietary.pescatarian',
});

/** Dictionary key used for dietary codes without a dedicated translation. */
export const UNKNOWN_DIETARY_LABEL_KEY: RecipeViewMessageKey =
  'dietary.unknown';

/** Known allergen codes (the major allergens listed in PRD section 24). */
export const ALLERGEN_CODES = [
  'milk',
  'egg',
  'gluten',
  'soy',
  'fish',
  'shellfish',
  'nuts',
  'peanuts',
  'sesame',
  'mustard',
  'celery',
  'sulphites',
] as const;

export type AllergenCode = (typeof ALLERGEN_CODES)[number];

/** Allergen code -> dictionary key. */
export const ALLERGEN_LABEL_KEYS: Readonly<
  Record<AllergenCode, RecipeViewMessageKey>
> = Object.freeze({
  milk: 'allergen.milk',
  egg: 'allergen.egg',
  gluten: 'allergen.gluten',
  soy: 'allergen.soy',
  fish: 'allergen.fish',
  shellfish: 'allergen.shellfish',
  nuts: 'allergen.nuts',
  peanuts: 'allergen.peanuts',
  sesame: 'allergen.sesame',
  mustard: 'allergen.mustard',
  celery: 'allergen.celery',
  sulphites: 'allergen.sulphites',
});

/** Dictionary key used for allergen codes without a dedicated translation. */
export const UNKNOWN_ALLERGEN_LABEL_KEY: RecipeViewMessageKey =
  'allergen.unknown';

/** Canonical nutrient order for the seeded `nutrition` JSON object. */
export const NUTRIENT_CODES = [
  'calories',
  'protein_g',
  'carbs_g',
  'fat_g',
  'fiber_g',
  'sugar_g',
  'sodium_mg',
  'saturated_fat_g',
  'cholesterol_mg',
] as const;

export type NutrientCode = (typeof NUTRIENT_CODES)[number];

export interface NutrientDefinition {
  readonly code: NutrientCode;
  readonly labelKey: RecipeViewMessageKey;
  readonly unit: string;
}

/** Metadata for each known nutrient: dictionary key and display unit. */
export const NUTRIENT_DEFINITIONS: Readonly<
  Record<NutrientCode, NutrientDefinition>
> = Object.freeze({
  calories: Object.freeze({
    code: 'calories',
    labelKey: 'nutrition.calories',
    unit: 'kcal',
  }),
  protein_g: Object.freeze({
    code: 'protein_g',
    labelKey: 'nutrition.protein',
    unit: 'g',
  }),
  carbs_g: Object.freeze({
    code: 'carbs_g',
    labelKey: 'nutrition.carbs',
    unit: 'g',
  }),
  fat_g: Object.freeze({
    code: 'fat_g',
    labelKey: 'nutrition.fat',
    unit: 'g',
  }),
  fiber_g: Object.freeze({
    code: 'fiber_g',
    labelKey: 'nutrition.fiber',
    unit: 'g',
  }),
  sugar_g: Object.freeze({
    code: 'sugar_g',
    labelKey: 'nutrition.sugar',
    unit: 'g',
  }),
  sodium_mg: Object.freeze({
    code: 'sodium_mg',
    labelKey: 'nutrition.sodium',
    unit: 'mg',
  }),
  saturated_fat_g: Object.freeze({
    code: 'saturated_fat_g',
    labelKey: 'nutrition.saturatedFat',
    unit: 'g',
  }),
  cholesterol_mg: Object.freeze({
    code: 'cholesterol_mg',
    labelKey: 'nutrition.cholesterol',
    unit: 'mg',
  }),
});

/** How the stored nutrition values are expressed. */
export type NutritionBasis = 'per_serving' | 'per_recipe';

/** How trustworthy the nutrition figures are (PRD section 5 accuracy labels). */
export type NutritionAccuracy = 'estimated' | 'calculated' | 'verified';

/** Accuracy code -> dictionary key. */
export const NUTRITION_ACCURACY_LABEL_KEYS: Readonly<
  Record<NutritionAccuracy, RecipeViewMessageKey>
> = Object.freeze({
  estimated: 'nutrition.accuracy.estimated',
  calculated: 'nutrition.accuracy.calculated',
  verified: 'nutrition.accuracy.verified',
});

/* -------------------------------------------------------------------------- */
/* Input types                                                                */
/* -------------------------------------------------------------------------- */

/** A value stored in both supported locales. */
export interface LocalizedPair {
  readonly en: string;
  readonly fa: string;
}

/** A nullable bilingual value, as stored for cultural background notes. */
export interface NullableLocalizedPair {
  readonly en: string | null;
  readonly fa: string | null;
}

/**
 * Optional reviewed translation record for one locale. When `status` is
 * present and not `'approved'`, the record is ignored (draft/rejected
 * translations never reach the public view-model).
 */
export interface RecipeTranslationInput {
  readonly name?: string | null;
  readonly description?: string | null;
  readonly culturalBackground?: string | null;
  readonly status?: string | null;
}

/** 1-5 star bucket counts. */
export type RatingDistribution = Readonly<Record<1 | 2 | 3 | 4 | 5, number>>;

/** Aggregate rating input for one independent dimension. */
export interface RecipeRatingInput {
  readonly average: number;
  readonly count: number;
  /** Optional per-star counts keyed 1..5. Missing buckets count as zero. */
  readonly distribution?: Partial<Record<1 | 2 | 3 | 4 | 5, number>>;
}

export interface RecipeOriginCountryInput {
  readonly id: number;
  readonly code: string;
  readonly slug: string;
  readonly names: LocalizedPair;
  readonly flagEmoji?: string | null;
}

export interface RecipeOriginRegionInput {
  readonly id: number;
  readonly slug: string;
  readonly names: LocalizedPair;
}

export interface RecipeOriginInput {
  readonly country: RecipeOriginCountryInput | null;
  readonly region: RecipeOriginRegionInput | null;
}

export interface RecipeCategoryInput {
  readonly id: number;
  readonly slug: string;
  readonly names: LocalizedPair;
  readonly description?: LocalizedPair | NullableLocalizedPair | null;
}

export interface RecipeTagInput {
  readonly id: number;
  readonly slug: string;
  readonly names: LocalizedPair;
  readonly kind?: string | null;
}

/** The recipe aggregate's scalar fields, as loaded from persistence. */
export interface RecipeRecordInput {
  readonly id: number;
  readonly slug: string;
  readonly status?: string | null;
  readonly names: LocalizedPair;
  readonly description: LocalizedPair;
  readonly culturalBackground?: NullableLocalizedPair | null;
  /** Optional approved translation overrides per locale. */
  readonly translations?: Partial<Record<LocaleCode, RecipeTranslationInput>>;
  readonly difficulty: Difficulty | string;
  readonly prepMinutes: number;
  readonly cookMinutes: number;
  readonly totalMinutes: number;
  /** Base serving count the recipe is written for. */
  readonly servings: number;
  readonly servingUnit?: string | null;
  /** Nutrient values keyed by code (`calories`, `protein_g`, ...). */
  readonly nutrition: Readonly<Record<string, number>>;
  /** Defaults to `per_serving`. */
  readonly nutritionBasis?: NutritionBasis;
  /** Defaults to `estimated`. */
  readonly nutritionAccuracy?: NutritionAccuracy;
  readonly dietaryFlags: readonly string[];
  readonly allergens: readonly string[];
  readonly sourceAttribution?: string | null;
  readonly sourceUrl?: string | null;
  readonly imageUrl?: string | null;
  readonly isPremium?: boolean;
  readonly isFeatured?: boolean;
  readonly publishedAt?: string | null;
  /** ISO timestamp of the last editorial review, when known. */
  readonly lastReviewedAt?: string | null;
  readonly foodRating: RecipeRatingInput;
  readonly tutorialRating: RecipeRatingInput;
}

/** Everything the pure builder needs. No database or I/O objects. */
export interface RecipeViewModelInput {
  readonly recipe: RecipeRecordInput;
  readonly origin: RecipeOriginInput;
  readonly category: RecipeCategoryInput | null;
  readonly tags: readonly RecipeTagInput[];
}

/* -------------------------------------------------------------------------- */
/* Output types                                                               */
/* -------------------------------------------------------------------------- */

/** A dietary flag or allergen with its dictionary key and localized label. */
export interface RecipeFlagView {
  readonly code: string;
  /** True when the code has a dedicated dictionary entry. */
  readonly known: boolean;
  readonly labelKey: RecipeViewMessageKey;
  readonly label: string;
}

export interface RecipeOriginCountryView {
  readonly id: number;
  readonly code: string;
  readonly slug: string;
  readonly name: string;
  readonly flagEmoji: string | null;
}

export interface RecipeOriginRegionView {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
}

export interface RecipeOriginView {
  readonly country: RecipeOriginCountryView | null;
  readonly region: RecipeOriginRegionView | null;
}

export interface RecipeCategoryView {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
}

export interface RecipeTagView {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly kind: string | null;
}

export interface RecipeTimesView {
  readonly prepMinutes: number;
  readonly cookMinutes: number;
  readonly totalMinutes: number;
  /** Localized `{minutes} min` strings. */
  readonly prepLabel: string;
  readonly cookLabel: string;
  readonly totalLabel: string;
}

export interface RecipeDifficultyView {
  readonly code: string;
  readonly labelKey: RecipeViewMessageKey | null;
  readonly label: string;
  readonly known: boolean;
}

export type RatingDimension = 'food' | 'tutorial';

/** One independent rating dimension: average, count and 1-5 distribution. */
export interface RecipeRatingView {
  readonly dimension: RatingDimension;
  readonly labelKey: RecipeViewMessageKey;
  readonly label: string;
  readonly average: number;
  readonly count: number;
  readonly distribution: RatingDistribution;
  readonly distributionTotal: number;
  readonly hasRatings: boolean;
}

export interface RecipeNutrientView {
  readonly code: string;
  readonly labelKey: RecipeViewMessageKey | null;
  readonly label: string;
  readonly unit: string;
  readonly perServing: number;
  readonly total: number;
}

export interface RecipeNutritionView {
  readonly basis: NutritionBasis;
  readonly baseServings: number;
  readonly selectedServings: number;
  readonly accuracy: NutritionAccuracy;
  readonly accuracyLabelKey: RecipeViewMessageKey;
  readonly accuracyLabel: string;
  readonly perServing: Readonly<Record<string, number>>;
  readonly total: Readonly<Record<string, number>>;
  readonly items: readonly RecipeNutrientView[];
}

export interface RecipeSourceView {
  readonly attribution: string;
  readonly url: string | null;
  readonly labelKey: RecipeViewMessageKey;
  readonly label: string;
}

/** The single view-model rendered by the recipe detail page. */
export interface RecipeViewModel {
  readonly id: number;
  readonly slug: string;
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  /** Localized primary title. */
  readonly name: string;
  /** Both localized titles, resolved from approved translations when present. */
  readonly localizedNames: LocalizedPair;
  readonly origin: RecipeOriginView;
  readonly category: RecipeCategoryView | null;
  readonly description: string;
  readonly culturalBackground: string;
  readonly times: RecipeTimesView;
  readonly difficulty: RecipeDifficultyView;
  readonly baseServings: number;
  /** Serving count selected by the reader (defaults to `baseServings`). */
  readonly servings: number;
  readonly servingUnit: string;
  readonly scale: number;
  readonly servingsLabel: string;
  readonly nutrition: RecipeNutritionView;
  readonly dietaryFlags: readonly RecipeFlagView[];
  readonly allergens: readonly RecipeFlagView[];
  readonly tags: readonly RecipeTagView[];
  readonly foodRating: RecipeRatingView;
  readonly tutorialRating: RecipeRatingView;
  readonly source: RecipeSourceView;
  readonly sourceAttribution: string;
  readonly sourceUrl: string | null;
  readonly lastReviewedAt: string | null;
  readonly lastReviewedAtLabel: string;
  readonly lastReviewedAtFormatted: string;
  readonly imageUrl: string | null;
  readonly isPremium: boolean;
  readonly isFeatured: boolean;
  readonly status: string | null;
  readonly publishedAt: string | null;
}

/** Options controlling locale and serving selection. */
export interface RecipeViewModelOptions {
  /** `en` or `fa`; unknown values fall back to English. */
  readonly locale?: string;
  /** Requested serving count; non-positive / invalid values use base servings. */
  readonly servings?: number;
  /** Overrides `recipe.nutritionBasis` when supplied. */
  readonly nutritionBasis?: NutritionBasis;
  /** Overrides `recipe.nutritionAccuracy` when supplied. */
  readonly nutritionAccuracy?: NutritionAccuracy;
}

/* -------------------------------------------------------------------------- */
/* Normalization helpers                                                      */
/* -------------------------------------------------------------------------- */

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNullableString(value: unknown): string | null {
  return isNonEmptyString(value) ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeInt(value: unknown, fallback = 0): number {
  const n = finiteNumber(value);
  if (n === null || n < 0) return fallback;
  return Math.floor(n);
}

function positiveFinite(value: unknown, fallback: number): number {
  const n = finiteNumber(value);
  if (n === null || n <= 0) return fallback;
  return n;
}

function roundTo2(value: number): number {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function formatCount(value: number): string {
  return Number.isInteger(value) ? String(value) : String(roundTo2(value));
}

function boolOf(value: unknown): boolean {
  return value === true;
}

function pickLocalized(pair: LocalizedPair, locale: LocaleCode): string {
  const primary = locale === 'fa' ? pair.fa : pair.en;
  if (isNonEmptyString(primary)) return primary.trim();
  const fallback = locale === 'fa' ? pair.en : pair.fa;
  return isNonEmptyString(fallback) ? fallback.trim() : '';
}

function pickNullableLocalized(
  pair: NullableLocalizedPair | null | undefined,
  locale: LocaleCode,
): string {
  if (pair === null || pair === undefined) return '';
  const primary = locale === 'fa' ? pair.fa : pair.en;
  if (isNonEmptyString(primary)) return primary.trim();
  const fallback = locale === 'fa' ? pair.en : pair.fa;
  return isNonEmptyString(fallback) ? fallback.trim() : '';
}

/**
 * Returns an approved translation record for `locale`, if one was supplied.
 * Draft, in-review and rejected records are never exposed publicly.
 */
function approvedTranslation(
  recipe: RecipeRecordInput,
  locale: LocaleCode,
): RecipeTranslationInput | undefined {
  const translations = recipe.translations;
  if (translations === null || translations === undefined) return undefined;
  const record = translations[locale];
  if (record === null || record === undefined) return undefined;
  const status = record.status;
  if (isNonEmptyString(status) && status.trim().toLowerCase() !== 'approved') {
    return undefined;
  }
  return record;
}

function localizedName(
  recipe: RecipeRecordInput,
  locale: LocaleCode,
): string {
  const override = approvedTranslation(recipe, locale)?.name;
  if (isNonEmptyString(override)) return override.trim();
  return pickLocalized(recipe.names, locale);
}

function localizedDescription(
  recipe: RecipeRecordInput,
  locale: LocaleCode,
): string {
  const override = approvedTranslation(recipe, locale)?.description;
  if (isNonEmptyString(override)) return override.trim();
  return pickLocalized(recipe.description, locale);
}

function localizedCulturalBackground(
  recipe: RecipeRecordInput,
  locale: LocaleCode,
): string {
  const override = approvedTranslation(recipe, locale)?.culturalBackground;
  if (isNonEmptyString(override)) return override.trim();
  return pickNullableLocalized(recipe.culturalBackground, locale);
}

/* -------------------------------------------------------------------------- */
/* Section builders                                                           */
/* -------------------------------------------------------------------------- */

function buildFlagViews(
  codes: readonly string[],
  mapping: Readonly<Record<string, RecipeViewMessageKey>>,
  unknownKey: RecipeViewMessageKey,
  locale: LocaleCode,
): readonly RecipeFlagView[] {
  const seen = new Set<string>();
  const views: RecipeFlagView[] = [];
  for (const raw of codes) {
    if (typeof raw !== 'string') continue;
    const code = raw.trim().toLowerCase();
    if (code === '' || seen.has(code)) continue;
    seen.add(code);
    const known = Object.prototype.hasOwnProperty.call(mapping, code);
    const labelKey = known ? mapping[code]! : unknownKey;
    views.push(
      Object.freeze({
        code,
        known,
        labelKey,
        label: tRecipeView(locale, labelKey),
      }),
    );
  }
  return Object.freeze(views);
}

/** Resolves one dietary flag code to a localized, keyed label. */
export function describeDietaryFlag(
  locale: unknown,
  code: string,
): RecipeFlagView {
  const resolved = resolveLocaleCode(locale);
  const normalized = typeof code === 'string' ? code.trim().toLowerCase() : '';
  const known = Object.prototype.hasOwnProperty.call(
    DIETARY_FLAG_LABEL_KEYS,
    normalized,
  );
  const labelKey = known
    ? DIETARY_FLAG_LABEL_KEYS[normalized as DietaryFlagCode]
    : UNKNOWN_DIETARY_LABEL_KEY;
  return Object.freeze({
    code: normalized,
    known,
    labelKey,
    label: tRecipeView(resolved, labelKey),
  });
}

/** Resolves one allergen code to a localized, keyed label. */
export function describeAllergen(
  locale: unknown,
  code: string,
): RecipeFlagView {
  const resolved = resolveLocaleCode(locale);
  const normalized = typeof code === 'string' ? code.trim().toLowerCase() : '';
  const known = Object.prototype.hasOwnProperty.call(
    ALLERGEN_LABEL_KEYS,
    normalized,
  );
  const labelKey = known
    ? ALLERGEN_LABEL_KEYS[normalized as AllergenCode]
    : UNKNOWN_ALLERGEN_LABEL_KEY;
  return Object.freeze({
    code: normalized,
    known,
    labelKey,
    label: tRecipeView(resolved, labelKey),
  });
}

function buildDifficulty(
  raw: unknown,
  locale: LocaleCode,
): RecipeDifficultyView {
  const code = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const known = (DIFFICULTIES as readonly string[]).includes(code);
  const labelKey = known ? DIFFICULTY_LABEL_KEYS[code as Difficulty] : null;
  return Object.freeze({
    code,
    labelKey,
    label: labelKey === null ? code : tRecipeView(locale, labelKey),
    known,
  });
}

function buildTimes(recipe: RecipeRecordInput, locale: LocaleCode): RecipeTimesView {
  const prepMinutes = nonNegativeInt(recipe.prepMinutes, 0);
  const cookMinutes = nonNegativeInt(recipe.cookMinutes, 0);
  const storedTotal = nonNegativeInt(recipe.totalMinutes, 0);
  const totalMinutes = storedTotal > 0 ? storedTotal : prepMinutes + cookMinutes;
  return Object.freeze({
    prepMinutes,
    cookMinutes,
    totalMinutes,
    prepLabel: tRecipeView(locale, 'time.minutes', { minutes: prepMinutes }),
    cookLabel: tRecipeView(locale, 'time.minutes', { minutes: cookMinutes }),
    totalLabel: tRecipeView(locale, 'time.minutes', { minutes: totalMinutes }),
  });
}

function normalizeRatingDistribution(
  distribution: Partial<Record<1 | 2 | 3 | 4 | 5, number>> | undefined,
): { distribution: RatingDistribution; distributionTotal: number } {
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let total = 0;
  if (distribution !== null && typeof distribution === 'object') {
    for (const star of [1, 2, 3, 4, 5] as const) {
      const raw = finiteNumber(distribution[star]);
      const count = raw !== null && raw > 0 ? Math.floor(raw) : 0;
      counts[star] = count;
      total += count;
    }
  }
  return { distribution: Object.freeze(counts), distributionTotal: total };
}

function buildRating(
  dimension: RatingDimension,
  input: RecipeRatingInput | undefined,
  locale: LocaleCode,
): RecipeRatingView {
  const labelKey: RecipeViewMessageKey =
    dimension === 'food' ? 'rating.food' : 'rating.tutorial';
  const rawAverage = finiteNumber(input?.average) ?? 0;
  const average = roundTo2(Math.min(5, Math.max(0, rawAverage)));
  const rawCount = finiteNumber(input?.count) ?? 0;
  const count = rawCount > 0 ? Math.floor(rawCount) : 0;
  const { distribution, distributionTotal } = normalizeRatingDistribution(
    input?.distribution,
  );
  return Object.freeze({
    dimension,
    labelKey,
    label: tRecipeView(locale, labelKey),
    average,
    count,
    distribution,
    distributionTotal,
    hasRatings: count > 0,
  });
}

function humanizeNutrientCode(code: string): string {
  const spaced = code.replace(/[_-]+/g, ' ').trim();
  return spaced === '' ? '' : spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function inferNutrientUnit(code: string): string {
  if (code === 'calories' || code === 'kcal') return 'kcal';
  if (code.endsWith('_mg') || code.endsWith('_mcg')) return 'mg';
  if (code.endsWith('_g')) return 'g';
  return '';
}

function buildNutrition(
  recipe: RecipeRecordInput,
  options: {
    readonly baseServings: number;
    readonly selectedServings: number;
    readonly basis: NutritionBasis;
    readonly accuracy: NutritionAccuracy;
    readonly locale: LocaleCode;
  },
): RecipeNutritionView {
  const { baseServings, selectedServings, basis, accuracy, locale } = options;
  const source = recipe.nutrition;
  const present = new Map<string, number>();
  if (source !== null && typeof source === 'object') {
    for (const key of Object.keys(source)) {
      const raw = finiteNumber(source[key]);
      if (raw === null) continue;
      present.set(key, raw < 0 ? 0 : raw);
    }
  }

  // Canonical nutrient order first, then any extra nutrients alphabetically.
  const orderedCodes: string[] = [];
  for (const code of NUTRIENT_CODES) {
    if (present.has(code)) orderedCodes.push(code);
  }
  const extras = Array.from(present.keys())
    .filter((code) => !(NUTRIENT_CODES as readonly string[]).includes(code))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  orderedCodes.push(...extras);

  const divisor = basis === 'per_recipe' ? baseServings : 1;
  const perServing: Record<string, number> = {};
  const total: Record<string, number> = {};
  const items: RecipeNutrientView[] = [];

  for (const code of orderedCodes) {
    const raw = present.get(code)!;
    const perServingValue = roundTo2(raw / divisor);
    const totalValue = roundTo2(perServingValue * selectedServings);
    perServing[code] = perServingValue;
    total[code] = totalValue;

    const definition = Object.prototype.hasOwnProperty.call(
      NUTRIENT_DEFINITIONS,
      code,
    )
      ? NUTRIENT_DEFINITIONS[code as NutrientCode]
      : undefined;

    items.push(
      Object.freeze({
        code,
        labelKey: definition === undefined ? null : definition.labelKey,
        label:
          definition === undefined
            ? humanizeNutrientCode(code)
            : tRecipeView(locale, definition.labelKey),
        unit: definition === undefined ? inferNutrientUnit(code) : definition.unit,
        perServing: perServingValue,
        total: totalValue,
      }),
    );
  }

  const accuracyLabelKey = NUTRITION_ACCURACY_LABEL_KEYS[accuracy];
  return Object.freeze({
    basis,
    baseServings,
    selectedServings,
    accuracy,
    accuracyLabelKey,
    accuracyLabel: tRecipeView(locale, accuracyLabelKey),
    perServing: Object.freeze(perServing),
    total: Object.freeze(total),
    items: Object.freeze(items),
  });
}

function buildOrigin(
  origin: RecipeOriginInput | null | undefined,
  locale: LocaleCode,
): RecipeOriginView {
  const country = origin?.country ?? null;
  const region = origin?.region ?? null;
  const countryView: RecipeOriginCountryView | null =
    country === null || country === undefined
      ? null
      : Object.freeze({
          id: nonNegativeInt(country.id, 0),
          code: asString(country.code),
          slug: asString(country.slug),
          name: pickLocalized(country.names, locale),
          flagEmoji: asNullableString(country.flagEmoji),
        });
  const regionView: RecipeOriginRegionView | null =
    region === null || region === undefined
      ? null
      : Object.freeze({
          id: nonNegativeInt(region.id, 0),
          slug: asString(region.slug),
          name: pickLocalized(region.names, locale),
        });
  return Object.freeze({ country: countryView, region: regionView });
}

function buildCategory(
  category: RecipeCategoryInput | null | undefined,
  locale: LocaleCode,
): RecipeCategoryView | null {
  if (category === null || category === undefined) return null;
  const description =
    category.description === null || category.description === undefined
      ? null
      : pickNullableLocalized(category.description, locale);
  return Object.freeze({
    id: nonNegativeInt(category.id, 0),
    slug: asString(category.slug),
    name: pickLocalized(category.names, locale),
    description: description === '' ? null : description,
  });
}

function buildTags(
  tags: readonly RecipeTagInput[] | null | undefined,
  locale: LocaleCode,
): readonly RecipeTagView[] {
  if (!Array.isArray(tags)) return Object.freeze([]);
  const seen = new Set<string>();
  const views: RecipeTagView[] = [];
  for (const tag of tags) {
    if (tag === null || tag === undefined) continue;
    const slug = asString(tag.slug).trim();
    const key = slug !== '' ? slug : `id:${nonNegativeInt(tag.id, 0)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    views.push(
      Object.freeze({
        id: nonNegativeInt(tag.id, 0),
        slug,
        name: pickLocalized(tag.names, locale),
        kind: asNullableString(tag.kind),
      }),
    );
  }
  return Object.freeze(views);
}

function normalizeReviewDate(
  value: unknown,
  locale: LocaleCode,
): { iso: string | null; formatted: string } {
  if (!isNonEmptyString(value)) return { iso: null, formatted: '' };
  const date = new Date(value.trim());
  if (Number.isNaN(date.getTime())) return { iso: null, formatted: '' };
  return { iso: date.toISOString(), formatted: formatDate(date, locale) };
}

/* -------------------------------------------------------------------------- */
/* Builder                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Builds the complete localized recipe view-model.
 *
 * Pure and deterministic: the same input and options always produce the same
 * frozen object, the input is never mutated, and no database, network or
 * clock is touched. `options.servings` selects the serving count used for
 * `nutrition.total` (and `servingsLabel`); `nutrition.perServing` never
 * changes with the selection. `options.locale` selects localized text and
 * date formatting; unknown locales fall back to English.
 */
export function buildRecipeViewModel(
  input: RecipeViewModelInput,
  options: RecipeViewModelOptions = {},
): RecipeViewModel {
  const locale = resolveLocaleCode(options.locale);
  const recipe = input.recipe;

  const baseServings = roundTo2(positiveFinite(recipe.servings, 1));
  const requestedServings = finiteNumber(options.servings);
  const selectedServings =
    requestedServings !== null && requestedServings > 0
      ? roundTo2(requestedServings)
      : baseServings;
  const scale = roundTo2(selectedServings / baseServings);

  const basis: NutritionBasis =
    options.nutritionBasis === 'per_recipe' ||
    options.nutritionBasis === 'per_serving'
      ? options.nutritionBasis
      : recipe.nutritionBasis === 'per_recipe'
        ? 'per_recipe'
        : 'per_serving';

  const accuracyCandidate = options.nutritionAccuracy ?? recipe.nutritionAccuracy;
  const accuracy: NutritionAccuracy =
    accuracyCandidate === 'calculated' || accuracyCandidate === 'verified'
      ? accuracyCandidate
      : 'estimated';

  const nutrition = buildNutrition(recipe, {
    baseServings,
    selectedServings,
    basis,
    accuracy,
    locale,
  });

  const localizedNames: LocalizedPair = Object.freeze({
    en: localizedName(recipe, 'en'),
    fa: localizedName(recipe, 'fa'),
  });

  const sourceAttributionRaw = asNullableString(recipe.sourceAttribution);
  const sourceAttribution =
    sourceAttributionRaw === null
      ? tRecipeView(locale, 'source.unknown')
      : sourceAttributionRaw.trim();
  const sourceUrl = asNullableString(recipe.sourceUrl);
  const source: RecipeSourceView = Object.freeze({
    attribution: sourceAttribution,
    url: sourceUrl,
    labelKey: 'source.label',
    label: tRecipeView(locale, 'source.label'),
  });

  const reviewed = normalizeReviewDate(recipe.lastReviewedAt, locale);
  const servingUnit = isNonEmptyString(recipe.servingUnit)
    ? recipe.servingUnit.trim()
    : 'servings';

  return Object.freeze({
    id: nonNegativeInt(recipe.id, 0),
    slug: asString(recipe.slug),
    locale,
    direction: getDirection(locale),
    name: localizedName(recipe, locale),
    localizedNames,
    origin: buildOrigin(input.origin, locale),
    category: buildCategory(input.category, locale),
    description: localizedDescription(recipe, locale),
    culturalBackground: localizedCulturalBackground(recipe, locale),
    times: buildTimes(recipe, locale),
    difficulty: buildDifficulty(recipe.difficulty, locale),
    baseServings,
    servings: selectedServings,
    servingUnit,
    scale,
    servingsLabel: tRecipeView(locale, 'servings.label', {
      servings: formatCount(selectedServings),
    }),
    nutrition,
    dietaryFlags: buildFlagViews(
      recipe.dietaryFlags ?? [],
      DIETARY_FLAG_LABEL_KEYS,
      UNKNOWN_DIETARY_LABEL_KEY,
      locale,
    ),
    allergens: buildFlagViews(
      recipe.allergens ?? [],
      ALLERGEN_LABEL_KEYS,
      UNKNOWN_ALLERGEN_LABEL_KEY,
      locale,
    ),
    tags: buildTags(input.tags, locale),
    foodRating: buildRating('food', recipe.foodRating, locale),
    tutorialRating: buildRating('tutorial', recipe.tutorialRating, locale),
    source,
    sourceAttribution,
    sourceUrl,
    lastReviewedAt: reviewed.iso,
    lastReviewedAtLabel: tRecipeView(locale, 'reviewed.label'),
    lastReviewedAtFormatted: reviewed.formatted,
    imageUrl: asNullableString(recipe.imageUrl),
    isPremium: boolOf(recipe.isPremium),
    isFeatured: boolOf(recipe.isFeatured),
    status: asNullableString(recipe.status),
    publishedAt: asNullableString(recipe.publishedAt),
  });
}
