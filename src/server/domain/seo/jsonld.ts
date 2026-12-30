/**
 * Schema.org Recipe JSON-LD builder (PRD section 27).
 *
 * `buildRecipeJsonLd` turns a plain recipe description into a Schema.org
 * `Recipe` object using only official, eligible properties:
 *
 *   name, image, description, url, author, datePublished, dateModified,
 *   prepTime, cookTime, totalTime (ISO 8601 durations), recipeYield,
 *   recipeCategory, recipeCuisine, keywords, recipeIngredient,
 *   recipeInstructions (array of HowToStep), nutrition (NutritionInformation),
 *   aggregateRating (AggregateRating), suitableForDiet, inLanguage.
 *
 * Video properties are deliberately never emitted: AI-generated cooking
 * videos are out of scope for Cookella.
 *
 * `serializeJsonLd` produces JSON safe to embed in an HTML `<script>` tag:
 * `<`, `>`, `&`, U+2028 and U+2029 are emitted as `\uXXXX` escapes, so the
 * output still parses back to the identical object with `JSON.parse` while no
 * `</script>` sequence can appear. The module is pure and deterministic.
 */
import { resolveLocaleCode, type LocaleCode } from '../../i18n/locale.ts';
import {
  cleanSeoText,
  normalizeSiteBaseUrl,
  resolveSeoImageUrl,
} from './metadata.ts';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

export const SCHEMA_ORG_CONTEXT = 'https://schema.org';
export const RECIPE_JSONLD_TYPE = 'Recipe';
export const RECIPE_JSONLD_SCRIPT_TYPE = 'application/ld+json';

/** Mapping from Cookella dietary flags to Schema.org RestrictedDiet URLs. */
export const DIET_TO_SCHEMA_DIET: Readonly<Record<string, string>> = Object.freeze({
  vegetarian: 'https://schema.org/VegetarianDiet',
  vegan: 'https://schema.org/VeganDiet',
  'gluten-free': 'https://schema.org/GlutenFreeDiet',
  'dairy-free': 'https://schema.org/LowLactoseDiet',
  'low-fat': 'https://schema.org/LowFatDiet',
  'low-calorie': 'https://schema.org/LowCalorieDiet',
  'low-salt': 'https://schema.org/LowSaltDiet',
  halal: 'https://schema.org/HalalDiet',
  kosher: 'https://schema.org/KosherDiet',
});

/** Mapping from Cookella nutrient codes to Schema.org NutritionInformation keys. */
export const NUTRIENT_TO_SCHEMA_KEY: Readonly<Record<string, string>> = Object.freeze({
  calories: 'calories',
  protein_g: 'proteinContent',
  carbs_g: 'carbohydrateContent',
  fat_g: 'fatContent',
  fiber_g: 'fiberContent',
  sugar_g: 'sugarContent',
  sodium_mg: 'sodiumContent',
  saturated_fat_g: 'saturatedFatContent',
  cholesterol_mg: 'cholesterolContent',
  trans_fat_g: 'transFatContent',
  unsaturated_fat_g: 'unsaturatedFatContent',
  serving_size: 'servingSize',
});

const NUTRIENT_UNITS: Readonly<Record<string, string>> = Object.freeze({
  calories: 'calories',
  protein_g: 'g',
  carbs_g: 'g',
  fat_g: 'g',
  fiber_g: 'g',
  sugar_g: 'g',
  sodium_mg: 'mg',
  saturated_fat_g: 'g',
  cholesterol_mg: 'mg',
  trans_fat_g: 'g',
  unsaturated_fat_g: 'g',
});

const PERSIAN_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'] as const;

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export interface JsonLdImageInput {
  readonly url?: string | null;
  readonly src?: string | null;
  readonly alt?: string | null;
  readonly caption?: string | null;
  readonly width?: number | null;
  readonly height?: number | null;
}

export interface RecipeJsonLdAuthorInput {
  readonly name: string;
  readonly url?: string | null;
}

export interface RecipeJsonLdRatingInput {
  /** Food rating average (alias: `ratingValue`). */
  readonly average?: number | null;
  readonly ratingValue?: number | null;
  /** Number of food ratings (alias: `reviewCount`). */
  readonly count?: number | null;
  readonly reviewCount?: number | null;
  readonly bestRating?: number | null;
  readonly worstRating?: number | null;
}

export interface RecipeJsonLdStepInput {
  readonly text: string;
  readonly name?: string | null;
  readonly url?: string | null;
  readonly image?: string | JsonLdImageInput | null;
}

export interface RecipeJsonLdInput {
  readonly name: string;
  readonly description?: string | null;
  /** Canonical page URL for the recipe (absolute, or root-relative). */
  readonly url?: string | null;
  readonly locale?: LocaleCode | string;
  readonly image?: string | JsonLdImageInput | readonly (string | JsonLdImageInput)[] | null;
  readonly author?: string | RecipeJsonLdAuthorInput | null;
  readonly datePublished?: string | null;
  readonly dateModified?: string | null;
  readonly prepMinutes?: number | null;
  readonly cookMinutes?: number | null;
  readonly totalMinutes?: number | null;
  /** Explicit yield string/number/list. Takes precedence over `servings`. */
  readonly recipeYield?: string | number | readonly (string | number)[] | null;
  /** Base serving count used to build `recipeYield` when none is given. */
  readonly servings?: number | null;
  readonly recipeCategory?: string | null;
  readonly recipeCuisine?: string | null;
  readonly keywords?: string | readonly string[] | null;
  /** Ingredient lines (alias: `ingredients`). */
  readonly recipeIngredient?: readonly string[] | null;
  readonly ingredients?: readonly string[] | null;
  /** Ordered steps as strings or step objects (alias: `instructions`). */
  readonly recipeInstructions?: readonly (string | RecipeJsonLdStepInput)[] | null;
  readonly instructions?: readonly (string | RecipeJsonLdStepInput)[] | null;
  /** Per-serving nutrient map keyed by Cookella nutrient codes. */
  readonly nutrition?: Readonly<Record<string, number>> | null;
  readonly aggregateRating?: RecipeJsonLdRatingInput | null;
  readonly suitableForDiet?: readonly string[] | null;
  readonly dietaryFlags?: readonly string[] | null;
}

export interface RecipeJsonLdOptions {
  readonly baseUrl?: string;
  readonly siteName?: string;
  readonly siteUrl?: string;
}

/* -------------------------------------------------------------------------- */
/* Primitive helpers                                                          */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function toPersianDigits(text: string): string {
  return text.replace(/[0-9]/g, (digit) => PERSIAN_DIGITS[Number(digit)] ?? digit);
}

function formatAmount(value: number): string {
  const rounded = roundTo(value, 2);
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function normalizeIsoDate(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const date = new Date(value.trim());
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

/**
 * Formats a duration in minutes as an ISO 8601 duration (`PT1H30M`).
 * Missing, negative or non-finite input is treated as zero (`PT0M`).
 */
export function formatIsoDuration(minutes: unknown): string {
  const total = Math.floor(finiteNonNegative(minutes) ?? 0);
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  let result = 'PT';
  if (hours > 0) result += `${hours}H`;
  if (mins > 0 || hours === 0) result += `${mins}M`;
  return result;
}

/**
 * Formats a serving count (or explicit yield) for `recipeYield` in the given
 * locale: `4` -> `"4 servings"` (en) / `"۴ نفر"` (fa).
 */
export function formatRecipeYield(servings: number, locale: unknown = 'en'): string {
  const code = resolveLocaleCode(locale);
  const n = Math.max(1, Math.floor(finiteNonNegative(servings) ?? 1));
  if (code === 'fa') return `${toPersianDigits(String(n))} نفر`;
  return `${n} ${n === 1 ? 'serving' : 'servings'}`;
}

function resolveAbsoluteUrl(value: unknown, baseUrl: string): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('..') || /\s/.test(trimmed)) {
      return null;
    }
    return `${baseUrl}${trimmed}`;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Section builders                                                           */
/* -------------------------------------------------------------------------- */

function buildImages(
  input: RecipeJsonLdInput['image'],
  baseUrl: string,
): readonly (string | Record<string, unknown>)[] {
  if (input === null || input === undefined) return [];
  const list = Array.isArray(input) ? input : [input];
  const images: (string | Record<string, unknown>)[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry === 'string') {
      const url = resolveSeoImageUrl(entry, baseUrl);
      if (url === null || seen.has(url)) continue;
      seen.add(url);
      images.push(url);
      continue;
    }
    if (!isPlainObject(entry)) continue;
    const image = entry as JsonLdImageInput;
    const url = resolveSeoImageUrl(image.url ?? image.src, baseUrl);
    if (url === null || seen.has(url)) continue;
    seen.add(url);
    const hasMetadata =
      cleanSeoText(image.alt ?? image.caption) !== '' ||
      finiteNonNegative(image.width) !== null ||
      finiteNonNegative(image.height) !== null;
    if (!hasMetadata) {
      images.push(url);
      continue;
    }
    const object: Record<string, unknown> = {
      '@type': 'ImageObject',
      url,
    };
    const caption = cleanSeoText(image.alt ?? image.caption);
    if (caption !== '') object.caption = caption;
    const width = finiteNonNegative(image.width);
    if (width !== null) object.width = Math.floor(width);
    const height = finiteNonNegative(image.height);
    if (height !== null) object.height = Math.floor(height);
    images.push(object);
  }
  return images;
}

function buildAuthor(
  input: RecipeJsonLdInput['author'],
  options: { siteName: string; siteUrl: string },
): Record<string, unknown> {
  if (typeof input === 'string') {
    const name = cleanSeoText(input);
    if (name !== '') return { '@type': 'Person', name };
  } else if (isPlainObject(input)) {
    const name = cleanSeoText((input as RecipeJsonLdAuthorInput).name);
    if (name !== '') {
      const author: Record<string, unknown> = { '@type': 'Person', name };
      const url = resolveAbsoluteUrl((input as RecipeJsonLdAuthorInput).url, options.siteUrl);
      if (url !== null) author.url = url;
      return author;
    }
  }
  return {
    '@type': 'Organization',
    name: options.siteName,
    url: options.siteUrl,
  };
}

function buildYield(input: RecipeJsonLdInput, locale: LocaleCode): string | readonly string[] | null {
  const explicit = input.recipeYield;
  if (explicit !== null && explicit !== undefined) {
    if (Array.isArray(explicit)) {
      const values = explicit
        .map((entry) =>
          typeof entry === 'number' ? formatRecipeYield(entry, locale) : cleanSeoText(entry),
        )
        .filter((entry) => entry !== '');
      if (values.length > 0) return values;
    } else if (typeof explicit === 'number') {
      return formatRecipeYield(explicit, locale);
    } else {
      const text = cleanSeoText(explicit);
      if (text !== '') return text;
    }
  }
  const servings = finiteNonNegative(input.servings);
  if (servings !== null && servings > 0) {
    return formatRecipeYield(servings, locale);
  }
  return null;
}

function buildIngredients(input: RecipeJsonLdInput): readonly string[] {
  const raw = input.recipeIngredient ?? input.ingredients ?? [];
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  for (const entry of raw) {
    const cleaned = cleanSeoText(entry);
    if (cleaned !== '') result.push(cleaned);
  }
  return result;
}

function buildInstructions(
  input: RecipeJsonLdInput,
  baseUrl: string,
): readonly Record<string, unknown>[] {
  const raw = input.recipeInstructions ?? input.instructions ?? [];
  if (!Array.isArray(raw)) return [];
  const steps: Record<string, unknown>[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const text = cleanSeoText(entry);
      if (text === '') continue;
      steps.push({
        '@type': 'HowToStep',
        position: steps.length + 1,
        text,
      });
      continue;
    }
    if (!isPlainObject(entry)) continue;
    const step = entry as unknown as RecipeJsonLdStepInput;
    const text = cleanSeoText(step.text);
    if (text === '') continue;
    const position = steps.length + 1;
    const object: Record<string, unknown> = {
      '@type': 'HowToStep',
      position,
      text,
    };
    const name = cleanSeoText(step.name);
    if (name !== '') object.name = name;
    if (typeof step.url === 'string' && step.url.trim() !== '') {
      const url = resolveAbsoluteUrl(step.url, baseUrl);
      if (url !== null) object.url = url;
    }
    if (step.image !== null && step.image !== undefined) {
      const imageUrl =
        typeof step.image === 'string'
          ? resolveSeoImageUrl(step.image, baseUrl)
          : resolveSeoImageUrl(step.image.url ?? step.image.src, baseUrl);
      if (imageUrl !== null) object.image = imageUrl;
    }
    steps.push(object);
  }
  return steps;
}

function buildKeywords(input: RecipeJsonLdInput): string | null {
  const raw = input.keywords;
  if (raw === null || raw === undefined) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  const cleaned: string[] = [];
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.split(',')) {
      const keyword = cleanSeoText(part);
      if (keyword !== '' && !cleaned.includes(keyword)) cleaned.push(keyword);
    }
  }
  return cleaned.length > 0 ? cleaned.join(', ') : null;
}

function buildNutrition(
  nutrition: RecipeJsonLdInput['nutrition'],
): Record<string, unknown> | null {
  if (!isPlainObject(nutrition)) return null;
  const result: Record<string, unknown> = { '@type': 'NutritionInformation' };
  let count = 0;
  for (const code of Object.keys(NUTRIENT_TO_SCHEMA_KEY)) {
    const schemaKey = NUTRIENT_TO_SCHEMA_KEY[code]!;
    const raw = nutrition[code];
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      const unit = NUTRIENT_UNITS[code] ?? '';
      const amount = `${formatAmount(raw)}${unit === '' ? '' : ` ${unit}`}`;
      result[schemaKey] = amount;
      count += 1;
    }
  }
  return count > 0 ? result : null;
}

function buildAggregateRating(
  input: RecipeJsonLdRatingInput | null | undefined,
): Record<string, unknown> | null {
  if (!isPlainObject(input)) return null;
  const rawValue = input.ratingValue ?? input.average;
  const rawCount = input.reviewCount ?? input.count;
  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) return null;
  if (typeof rawCount !== 'number' || !Number.isFinite(rawCount)) return null;
  const count = Math.floor(rawCount);
  if (count <= 0) return null;

  const bestRating = finiteNonNegative(input.bestRating) ?? 5;
  const worstRating = finiteNonNegative(input.worstRating) ?? 1;
  if (bestRating <= worstRating) return null;
  if (rawValue < worstRating || rawValue > bestRating) return null;

  return {
    '@type': 'AggregateRating',
    ratingValue: roundTo(rawValue, 2),
    reviewCount: count,
    bestRating,
    worstRating,
  };
}

function buildSuitableForDiet(input: RecipeJsonLdInput): readonly string[] {
  const flags: string[] = [];
  for (const raw of [...(input.suitableForDiet ?? []), ...(input.dietaryFlags ?? [])]) {
    if (typeof raw !== 'string') continue;
    const code = raw.trim().toLowerCase();
    if (code === '') continue;
    const mapped = DIET_TO_SCHEMA_DIET[code] ?? (/^https?:\/\//.test(code) ? code : null);
    if (mapped !== null && !flags.includes(mapped)) flags.push(mapped);
  }
  return flags.sort();
}

/* -------------------------------------------------------------------------- */
/* Recipe JSON-LD                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Builds a Schema.org `Recipe` JSON-LD object for one locale.
 *
 * Optional fields are omitted rather than emitted as `null` when there is no
 * accurate value (for example an `aggregateRating` with zero reviews).
 * `prepTime`, `cookTime` and `totalTime` are always present ISO 8601
 * durations; `totalTime` falls back to prep + cook when not supplied.
 */
export function buildRecipeJsonLd(
  input: RecipeJsonLdInput,
  options: RecipeJsonLdOptions = {},
): Record<string, unknown> {
  const locale: LocaleCode = resolveLocaleCode(input.locale);
  const siteUrl = normalizeSiteBaseUrl(options.siteUrl ?? options.baseUrl);
  const siteName = cleanSeoText(options.siteName) || 'Cookella';

  const prep = finiteNonNegative(input.prepMinutes) ?? 0;
  const cook = finiteNonNegative(input.cookMinutes) ?? 0;
  const storedTotal = finiteNonNegative(input.totalMinutes) ?? 0;
  const total = storedTotal > 0 ? storedTotal : prep + cook;

  const result: Record<string, unknown> = {
    '@context': SCHEMA_ORG_CONTEXT,
    '@type': RECIPE_JSONLD_TYPE,
    name: cleanSeoText(input.name),
  };

  const url = resolveAbsoluteUrl(input.url, siteUrl);
  if (url !== null) result.url = url;

  const description = cleanSeoText(input.description);
  if (description !== '') result.description = description;

  const images = buildImages(input.image, siteUrl);
  if (images.length > 0) result.image = images;

  result.author = buildAuthor(input.author, { siteName, siteUrl });

  const datePublished = normalizeIsoDate(input.datePublished);
  if (datePublished !== null) result.datePublished = datePublished;
  const dateModified = normalizeIsoDate(input.dateModified);
  if (dateModified !== null) result.dateModified = dateModified;

  result.prepTime = formatIsoDuration(prep);
  result.cookTime = formatIsoDuration(cook);
  result.totalTime = formatIsoDuration(total);

  const recipeYield = buildYield(input, locale);
  if (recipeYield !== null) result.recipeYield = recipeYield;

  const category = cleanSeoText(input.recipeCategory);
  if (category !== '') result.recipeCategory = category;
  const cuisine = cleanSeoText(input.recipeCuisine);
  if (cuisine !== '') result.recipeCuisine = cuisine;

  const keywords = buildKeywords(input);
  if (keywords !== null) result.keywords = keywords;

  const ingredients = buildIngredients(input);
  if (ingredients.length > 0) result.recipeIngredient = ingredients;

  const instructions = buildInstructions(input, siteUrl);
  if (instructions.length > 0) result.recipeInstructions = instructions;

  const nutrition = buildNutrition(input.nutrition);
  if (nutrition !== null) result.nutrition = nutrition;

  const aggregateRating = buildAggregateRating(input.aggregateRating);
  if (aggregateRating !== null) result.aggregateRating = aggregateRating;

  const diets = buildSuitableForDiet(input);
  if (diets.length > 0) result.suitableForDiet = diets;

  result.inLanguage = locale;

  return result;
}

/* -------------------------------------------------------------------------- */
/* Serialization                                                              */
/* -------------------------------------------------------------------------- */

const JSON_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
});

/**
 * Serializes a JSON-LD value to JSON that is safe inside an HTML `<script>`
 * element. The result is still valid JSON: `JSON.parse(serializeJsonLd(x))`
 * deep-equals `x`.
 */
export function serializeJsonLd(value: unknown): string {
  const json = JSON.stringify(value);
  if (typeof json !== 'string') {
    throw new TypeError('JSON-LD value is not JSON-serializable.');
  }
  return json.replace(/[<>&\u2028\u2029]/g, (char) => JSON_ESCAPES[char] ?? char);
}

/**
 * Renders a complete `<script type="application/ld+json">` element for
 * embedding in a page. All text comes from already-escaped JSON.
 */
export function renderJsonLdScript(value: unknown): string {
  return `<script type="${RECIPE_JSONLD_SCRIPT_TYPE}">${serializeJsonLd(value)}</script>`;
}
