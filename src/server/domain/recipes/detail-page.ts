/**
 * Page data-loading service for the public recipe detail page
 * (`/[locale]/recipes/[slug]`, PRD sections 4.1-4.4, 11, 12, 21, 22).
 *
 * App Router pages call `loadRecipeDetailPage` and never touch repositories,
 * SQL or the view-model builder's raw inputs directly. The loader composes:
 *
 *   - `RecipeDetailRepository` to read the published aggregate by slug,
 *   - `buildRecipeViewModel` to produce the complete, localized, immutable
 *     `RecipeViewModel` (origin, category, times, difficulty, servings,
 *     per-serving nutrition, dietary flags, allergens, tags, both rating
 *     dimensions, attribution and last-reviewed date),
 *   - `createIngredientListState` to produce the density-aware, scalable
 *     ingredient list (servings stepper and metric/imperial toggle state),
 *   - the recipe detail dictionary for localized page chrome.
 *
 * Unknown, unpublished, deleted or malformed slugs return a
 * `{ status: 'not-found' }` signal (`isRecipeNotFound`) so the page calls
 * Next's `notFound()`. The loader issues no SQL itself and never mutates its
 * inputs.
 */
import type { DatabaseSync } from 'node:sqlite';

import {
  getDirection,
  resolveLocaleCode,
  type LocaleCode,
  type TextDirection,
} from '../../i18n/locale.ts';
import {
  RecipeDetailRepository,
  type RecipeDetailAggregate,
  type RecipeDetailIngredientRow,
  type RecipeDetailRecipeRow,
} from '../../repositories/recipe-detail.repository.ts';
import { tRecipeView } from './view-model.ts';
import {
  buildRecipeViewModel,
  type LocalizedPair,
  type NullableLocalizedPair,
  type RecipeRecordInput,
  type RecipeTagInput,
  type RecipeTranslationInput,
  type RecipeViewModel,
} from './view-model.ts';
import {
  createIngredientListState,
  type IngredientListSource,
  type IngredientListState,
  type MeasurementSystem,
} from './ingredient-list.ts';
import {
  getRecipeDetailStrings,
  type RecipeDetailStrings,
} from './detail-strings.ts';

/* -------------------------------------------------------------------------- */
/* Result types                                                               */
/* -------------------------------------------------------------------------- */

/** Returned for an unknown, unpublished or deleted recipe slug. */
export interface RecipeDetailNotFound {
  readonly status: 'not-found';
  readonly resource: 'recipe';
  readonly slug: string;
}

/** One ordered method step, localized for the route locale. */
export interface RecipeStepView {
  readonly id: string;
  readonly position: number;
  readonly instruction: string;
  readonly durationMinutes: number | null;
  readonly durationLabel: string | null;
  readonly tip: string | null;
  readonly safetyNote: string | null;
}

/** Complete payload rendered by `/[locale]/recipes/[slug]`. */
export interface RecipeDetailPageData {
  readonly status: 'ok';
  readonly kind: 'recipe';
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  /** Complete section 4.1 view-model. */
  readonly viewModel: RecipeViewModel;
  /** Ingredient list state (scaling + metric/imperial conversion). */
  readonly ingredients: IngredientListState;
  /** Ordered, localized method steps. */
  readonly steps: readonly RecipeStepView[];
  /** Localized page chrome strings. */
  readonly strings: RecipeDetailStrings;
}

export type RecipeDetailPageResult = RecipeDetailPageData | RecipeDetailNotFound;

export interface RecipeDetailPageOptions {
  /** `en` or `fa`; unknown values fall back to English. */
  readonly locale?: string;
  /** Requested serving count; invalid values use the recipe base servings. */
  readonly servings?: number;
  /** Initial measurement system; defaults to the recipe's first measured unit. */
  readonly unitSystem?: MeasurementSystem | string;
}

/** Maximum servings accepted from a query string (matches the stepper). */
export const MAX_RECIPE_DETAIL_SERVINGS = 99;

/* -------------------------------------------------------------------------- */
/* Query parsing                                                              */
/* -------------------------------------------------------------------------- */

/** Parses a `?servings=` query value into a positive whole number, or undefined. */
export function parseServingsQuery(value: unknown): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return undefined;
  return parsed > MAX_RECIPE_DETAIL_SERVINGS
    ? MAX_RECIPE_DETAIL_SERVINGS
    : parsed;
}

/** Parses a `?units=` query value; only `metric` and `imperial` are accepted. */
export function parseUnitSystemQuery(
  value: unknown,
): MeasurementSystem | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'metric' || normalized === 'imperial'
    ? normalized
    : undefined;
}

/** True when a loader result is the not-found signal. */
export function isRecipeNotFound<T extends { status: string }>(
  result: T | RecipeDetailNotFound,
): result is RecipeDetailNotFound {
  return result.status === 'not-found';
}

/* -------------------------------------------------------------------------- */
/* Parsing helpers                                                            */
/* -------------------------------------------------------------------------- */

function parseStringArray(json: string | null | undefined): string[] {
  if (typeof json !== 'string' || json.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter((value) => value !== '');
  } catch {
    return [];
  }
}

function parseNumberRecord(json: string | null | undefined): Record<string, number> {
  if (typeof json !== 'string' || json.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function nullableText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function pair(en: string | null | undefined, fa: string | null | undefined): LocalizedPair {
  return { en: en ?? '', fa: fa ?? '' };
}

function nullablePair(
  en: string | null | undefined,
  fa: string | null | undefined,
): NullableLocalizedPair | null {
  const enText = nullableText(en);
  const faText = nullableText(fa);
  if (enText === null && faText === null) return null;
  return { en: enText, fa: faText };
}

/* -------------------------------------------------------------------------- */
/* Aggregate mapping                                                          */
/* -------------------------------------------------------------------------- */

function buildTranslationInputs(
  aggregate: RecipeDetailAggregate,
): Partial<Record<LocaleCode, RecipeTranslationInput>> | undefined {
  const translations: Partial<Record<LocaleCode, RecipeTranslationInput>> = {};
  let any = false;
  for (const row of aggregate.translations) {
    if (row.locale !== 'en' && row.locale !== 'fa') continue;
    any = true;
    translations[row.locale] = {
      name: row.name,
      description: row.description,
      culturalBackground: row.cultural_background,
      status: row.status,
    };
  }
  return any ? translations : undefined;
}

function toIngredientSources(
  aggregate: RecipeDetailAggregate,
  locale: LocaleCode,
): IngredientListSource[] {
  return aggregate.ingredients.map((ingredient: RecipeDetailIngredientRow) => {
    const quantity =
      typeof ingredient.quantity === 'number' &&
      Number.isFinite(ingredient.quantity) &&
      ingredient.quantity > 0
        ? ingredient.quantity
        : null;
    const note =
      locale === 'fa'
        ? nullableText(ingredient.notes_fa) ?? nullableText(ingredient.notes_en)
        : nullableText(ingredient.notes_en) ?? nullableText(ingredient.notes_fa);
    return {
      id: `ing-${ingredient.position}`,
      name: locale === 'fa' ? ingredient.name_fa : ingredient.name_en,
      quantity,
      unit: ingredient.unit,
      density: ingredient.density_g_per_ml,
      optional: Number(ingredient.is_optional) !== 0,
      note,
    };
  });
}

function collectAllergens(aggregate: RecipeDetailAggregate): string[] {
  const seen = new Set<string>();
  const all: string[] = [];
  const add = (code: string) => {
    const normalized = code.trim().toLowerCase();
    if (normalized === '' || seen.has(normalized)) return;
    seen.add(normalized);
    all.push(normalized);
  };
  for (const code of parseStringArray(aggregate.recipe.allergens)) add(code);
  for (const ingredient of aggregate.ingredients) {
    for (const code of parseStringArray(ingredient.allergens)) add(code);
  }
  return all;
}

function toRecordInput(
  aggregate: RecipeDetailAggregate,
  locale: LocaleCode,
): RecipeRecordInput {
  const row: RecipeDetailRecipeRow = aggregate.recipe;
  const translations = buildTranslationInputs(aggregate);
  return {
    id: Number(row.id),
    slug: row.slug,
    status: row.status,
    names: pair(row.name_en, row.name_fa),
    description: pair(row.description_en, row.description_fa),
    culturalBackground: nullablePair(
      row.cultural_background_en,
      row.cultural_background_fa,
    ),
    ...(translations === undefined ? {} : { translations }),
    difficulty: row.difficulty,
    prepMinutes: Number(row.prep_minutes),
    cookMinutes: Number(row.cook_minutes),
    totalMinutes: Number(row.total_minutes),
    servings: Number(row.servings),
    servingUnit: row.serving_unit,
    nutrition: parseNumberRecord(row.nutrition),
    nutritionBasis: 'per_serving',
    nutritionAccuracy: 'estimated',
    dietaryFlags: parseStringArray(row.dietary_flags),
    allergens: collectAllergens(aggregate),
    sourceAttribution: row.source_attribution,
    sourceUrl: row.source_url,
    imageUrl: row.image_url,
    isPremium: Number(row.is_premium) !== 0,
    isFeatured: Number(row.is_featured) !== 0,
    publishedAt: row.published_at,
    lastReviewedAt: row.last_reviewed_at,
    foodRating: {
      average: Number(row.food_rating_avg),
      count: Number(row.food_rating_count),
      distribution: aggregate.foodDistribution,
    },
    tutorialRating: {
      average: Number(row.tutorial_rating_avg),
      count: Number(row.tutorial_rating_count),
      distribution: aggregate.tutorialDistribution,
    },
  };
}

function toTagInputs(aggregate: RecipeDetailAggregate): RecipeTagInput[] {
  return aggregate.tags.map((tag) => ({
    id: Number(tag.id),
    slug: tag.slug,
    names: pair(tag.name_en, tag.name_fa),
    kind: tag.kind,
  }));
}

function toOriginInput(aggregate: RecipeDetailAggregate) {
  const row = aggregate.recipe;
  return {
    country:
      row.country_id === null || row.country_slug === null || row.country_code === null
        ? null
        : {
            id: Number(row.country_id),
            code: row.country_code,
            slug: row.country_slug,
            names: pair(row.country_name_en, row.country_name_fa),
            flagEmoji: row.country_flag_emoji,
          },
    region:
      row.region_id === null || row.region_slug === null
        ? null
        : {
            id: Number(row.region_id),
            slug: row.region_slug,
            names: pair(row.region_name_en, row.region_name_fa),
          },
  };
}

function toCategoryInput(aggregate: RecipeDetailAggregate) {
  const row = aggregate.recipe;
  if (row.category_id === null || row.category_slug === null) return null;
  return {
    id: Number(row.category_id),
    slug: row.category_slug,
    names: pair(row.category_name_en, row.category_name_fa),
    description: nullablePair(
      row.category_description_en,
      row.category_description_fa,
    ),
  };
}

function toStepViews(
  aggregate: RecipeDetailAggregate,
  locale: LocaleCode,
): RecipeStepView[] {
  return aggregate.steps.map((step) => {
    const duration =
      typeof step.duration_minutes === 'number' &&
      Number.isFinite(step.duration_minutes) &&
      step.duration_minutes > 0
        ? Math.round(step.duration_minutes)
        : null;
    return Object.freeze({
      id: `step-${step.position}`,
      position: Number(step.position),
      instruction:
        locale === 'fa' ? step.instruction_fa : step.instruction_en,
      durationMinutes: duration,
      durationLabel:
        duration === null
          ? null
          : tRecipeView(locale, 'time.minutes', { minutes: duration }),
      tip:
        locale === 'fa'
          ? nullableText(step.tip_fa) ?? nullableText(step.tip_en)
          : nullableText(step.tip_en) ?? nullableText(step.tip_fa),
      safetyNote:
        locale === 'fa'
          ? nullableText(step.safety_note_fa) ?? nullableText(step.safety_note_en)
          : nullableText(step.safety_note_en) ?? nullableText(step.safety_note_fa),
    });
  });
}

function notFound(slug: unknown): RecipeDetailNotFound {
  return {
    status: 'not-found',
    resource: 'recipe',
    slug: typeof slug === 'string' ? slug.trim() : '',
  };
}

/* -------------------------------------------------------------------------- */
/* Loader                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Loads everything `/[locale]/recipes/[slug]` renders. Returns a
 * `{ status: 'not-found' }` signal for unknown, blank, unpublished or deleted
 * slugs. Serving selection (`options.servings`) scales both the ingredient
 * list and the nutrition total; invalid values fall back to base servings.
 */
export function loadRecipeDetailPage(
  db: DatabaseSync,
  slug: string,
  options: RecipeDetailPageOptions = {},
): RecipeDetailPageResult {
  const cleanSlug = typeof slug === 'string' ? slug.trim() : '';
  if (cleanSlug === '') return notFound(slug);

  const locale = resolveLocaleCode(options.locale);
  const repository = new RecipeDetailRepository(db);
  const aggregate = repository.findPublishedBySlug(cleanSlug);
  if (aggregate === null) return notFound(slug);

  const viewModel = buildRecipeViewModel(
    {
      recipe: toRecordInput(aggregate, locale),
      origin: toOriginInput(aggregate),
      category: toCategoryInput(aggregate),
      tags: toTagInputs(aggregate),
    },
    {
      locale,
      servings: options.servings,
    },
  );

  const unitSystem: MeasurementSystem | undefined =
    options.unitSystem === 'metric' || options.unitSystem === 'imperial'
      ? options.unitSystem
      : undefined;

  const ingredients = createIngredientListState({
    ingredients: toIngredientSources(aggregate, locale),
    baseServings: viewModel.baseServings,
    locale,
    servings: viewModel.servings,
    ...(unitSystem === undefined ? {} : { unitSystem }),
  });

  return {
    status: 'ok',
    kind: 'recipe',
    locale,
    direction: getDirection(locale),
    viewModel,
    ingredients,
    steps: Object.freeze(toStepViews(aggregate, locale)),
    strings: getRecipeDetailStrings(locale),
  };
}
