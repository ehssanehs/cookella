/**
 * Loads a published recipe from SQLite into the plain, serialisable
 * `CookingRecipe` view model consumed by the cooking surface.
 *
 * Content is localized to the route locale (approved `recipe_translations`
 * rows win over the base bilingual columns). Only text and structured step /
 * ingredient data is exposed; no image URLs are carried into the cooking
 * surface, so it renders without any remote asset.
 */
import type { DatabaseSync } from 'node:sqlite';

import {
  getDirection,
  resolveLocaleCode,
  type LocaleCode,
  type TextDirection,
} from '../../i18n/locale.ts';

export interface CookingIngredient {
  readonly id: string;
  readonly name: string;
  readonly quantity: number;
  readonly unit: string;
  readonly category: string;
  readonly optional: boolean;
  readonly note: string | null;
}

export interface CookingStep {
  readonly id: string;
  readonly position: number;
  readonly instruction: string;
  readonly durationMinutes: number | null;
  readonly tip: string | null;
  readonly safetyNote: string | null;
}

export interface CookingRecipe {
  /** Stable identifier used as the cooking-session key (the recipe slug). */
  readonly recipeId: string;
  readonly slug: string;
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  readonly title: string;
  readonly description: string;
  readonly servings: number;
  readonly steps: readonly CookingStep[];
  readonly ingredients: readonly CookingIngredient[];
}

interface RecipeRow {
  id: number;
  slug: string;
  name_en: string;
  name_fa: string;
  description_en: string;
  description_fa: string;
  servings: number;
  translation_name: string | null;
  translation_description: string | null;
}

interface StepRow {
  position: number;
  instruction_en: string;
  instruction_fa: string;
  duration_minutes: number | null;
  tip_en: string | null;
  tip_fa: string | null;
  safety_note_en: string | null;
  safety_note_fa: string | null;
}

interface IngredientRow {
  position: number;
  name_en: string;
  name_fa: string;
  quantity: number;
  unit: string;
  category: string;
  notes_en: string | null;
  notes_fa: string | null;
  is_optional: number;
}

function pick(locale: LocaleCode, en: string, fa: string): string {
  return locale === 'fa' ? fa : en;
}

function optionalText(value: string | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Loads a published, non-deleted recipe by slug and localizes it.
 * Returns `null` when the recipe does not exist or is not published.
 */
export function loadCookingRecipe(
  db: DatabaseSync,
  slug: string,
  rawLocale: string,
): CookingRecipe | null {
  const locale = resolveLocaleCode(rawLocale);
  const cleanSlug = typeof slug === 'string' ? slug.trim() : '';
  if (cleanSlug === '') return null;

  const row = db
    .prepare(
      `SELECT r.id, r.slug, r.name_en, r.name_fa,
              r.description_en, r.description_fa, r.servings,
              t.name AS translation_name,
              t.description AS translation_description
         FROM recipes r
         LEFT JOIN recipe_translations t
           ON t.recipe_id = r.id AND t.locale = ? AND t.status = 'approved'
        WHERE r.slug = ? AND r.status = 'published' AND r.deleted_at IS NULL
        LIMIT 1`,
    )
    .get(locale, cleanSlug) as unknown as RecipeRow | undefined;
  if (row === undefined) return null;

  const stepRows = db
    .prepare(
      `SELECT position, instruction_en, instruction_fa, duration_minutes,
              tip_en, tip_fa, safety_note_en, safety_note_fa
         FROM steps
        WHERE recipe_id = ?
        ORDER BY position ASC`,
    )
    .all(row.id) as unknown as StepRow[];

  const ingredientRows = db
    .prepare(
      `SELECT position, name_en, name_fa, quantity, unit, category,
              notes_en, notes_fa, is_optional
         FROM ingredients
        WHERE recipe_id = ?
        ORDER BY position ASC`,
    )
    .all(row.id) as unknown as IngredientRow[];

  const steps: CookingStep[] = stepRows.map((step) => ({
    id: `step-${step.position}`,
    position: step.position,
    instruction: pick(locale, step.instruction_en, step.instruction_fa),
    durationMinutes:
      typeof step.duration_minutes === 'number' && step.duration_minutes > 0
        ? step.duration_minutes
        : null,
    tip: optionalText(pick(locale, step.tip_en ?? '', step.tip_fa ?? '')),
    safetyNote: optionalText(
      pick(locale, step.safety_note_en ?? '', step.safety_note_fa ?? ''),
    ),
  }));

  const ingredients: CookingIngredient[] = ingredientRows.map((ingredient) => ({
    id: `ing-${ingredient.position}`,
    name: pick(locale, ingredient.name_en, ingredient.name_fa),
    quantity: Number.isFinite(ingredient.quantity) ? ingredient.quantity : 0,
    unit: ingredient.unit,
    category: ingredient.category,
    optional: ingredient.is_optional === 1,
    note: optionalText(pick(locale, ingredient.notes_en ?? '', ingredient.notes_fa ?? '')),
  }));

  const title =
    optionalText(row.translation_name) ?? pick(locale, row.name_en, row.name_fa);
  const description =
    optionalText(row.translation_description) ??
    pick(locale, row.description_en, row.description_fa);

  return Object.freeze({
    recipeId: row.slug,
    slug: row.slug,
    locale,
    direction: getDirection(locale),
    title,
    description,
    servings: row.servings > 0 ? row.servings : 1,
    steps: Object.freeze(steps),
    ingredients: Object.freeze(ingredients),
  });
}
