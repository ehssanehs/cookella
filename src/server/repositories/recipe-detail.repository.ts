/**
 * Read repository for the public recipe detail page (PRD sections 4.1-4.3,
 * 5, 21, 24).
 *
 * This is the only module that issues SQL for `/[locale]/recipes/[slug]`.
 * It returns published, non-deleted recipes by exact slug together with:
 *
 *   - origin country, region and category (bilingual names/descriptions),
 *   - every structured ingredient (quantity, unit, density, optional flag,
 *     per-ingredient allergens, localized notes),
 *   - ordered steps (instruction, duration, tip, safety note),
 *   - localized tags,
 *   - approved translation records only (draft/in-review/rejected never leave
 *     the repository),
 *   - independent food and tutorial rating distributions aggregated from the
 *     `ratings` table.
 *
 * Every statement is parameterized; user input never reaches SQL text. The
 * repository never opens a connection: callers pass an open, migrated handle.
 */
import type { DatabaseSync } from 'node:sqlite';

import type { RatingDistribution } from '../domain/recipes/view-model.ts';

/** Scalar recipe row joined with origin and category columns. */
export interface RecipeDetailRecipeRow {
  id: number;
  slug: string;
  status: string;
  name_en: string;
  name_fa: string;
  description_en: string;
  description_fa: string;
  cultural_background_en: string | null;
  cultural_background_fa: string | null;
  difficulty: string;
  prep_minutes: number;
  cook_minutes: number;
  total_minutes: number;
  servings: number;
  serving_unit: string;
  nutrition: string;
  dietary_flags: string;
  allergens: string;
  source_attribution: string | null;
  source_url: string | null;
  image_url: string | null;
  is_premium: number;
  is_featured: number;
  published_at: string | null;
  last_reviewed_at: string | null;
  food_rating_avg: number;
  food_rating_count: number;
  tutorial_rating_avg: number;
  tutorial_rating_count: number;
  country_id: number | null;
  country_code: string | null;
  country_slug: string | null;
  country_name_en: string | null;
  country_name_fa: string | null;
  country_flag_emoji: string | null;
  region_id: number | null;
  region_slug: string | null;
  region_name_en: string | null;
  region_name_fa: string | null;
  category_id: number | null;
  category_slug: string | null;
  category_name_en: string | null;
  category_name_fa: string | null;
  category_description_en: string | null;
  category_description_fa: string | null;
}

export interface RecipeDetailIngredientRow {
  id: number;
  position: number;
  name_en: string;
  name_fa: string;
  quantity: number;
  unit: string;
  density_g_per_ml: number | null;
  category: string;
  notes_en: string | null;
  notes_fa: string | null;
  is_optional: number;
  allergens: string;
}

export interface RecipeDetailStepRow {
  id: number;
  position: number;
  instruction_en: string;
  instruction_fa: string;
  duration_minutes: number | null;
  tip_en: string | null;
  tip_fa: string | null;
  safety_note_en: string | null;
  safety_note_fa: string | null;
}

export interface RecipeDetailTagRow {
  id: number;
  slug: string;
  name_en: string;
  name_fa: string;
  kind: string | null;
}

export interface RecipeDetailTranslationRow {
  locale: string;
  name: string;
  description: string;
  cultural_background: string | null;
  status: string;
}

export interface RecipeDetailRatingRow {
  food_rating: number | null;
  tutorial_rating: number | null;
}

/** Normalized aggregate returned to the domain service. */
export interface RecipeDetailAggregate {
  readonly recipe: RecipeDetailRecipeRow;
  readonly ingredients: readonly RecipeDetailIngredientRow[];
  readonly steps: readonly RecipeDetailStepRow[];
  readonly tags: readonly RecipeDetailTagRow[];
  readonly translations: readonly RecipeDetailTranslationRow[];
  readonly foodDistribution: RatingDistribution;
  readonly tutorialDistribution: RatingDistribution;
}

const RECIPE_SELECT = `
  SELECT r.id, r.slug, r.status,
         r.name_en, r.name_fa,
         r.description_en, r.description_fa,
         r.cultural_background_en, r.cultural_background_fa,
         r.difficulty, r.prep_minutes, r.cook_minutes, r.total_minutes,
         r.servings, r.serving_unit, r.nutrition, r.dietary_flags, r.allergens,
         r.source_attribution, r.source_url, r.image_url,
         r.is_premium, r.is_featured, r.published_at,
         r.food_rating_avg, r.food_rating_count,
         r.tutorial_rating_avg, r.tutorial_rating_count,
         COALESCE(
           (SELECT MAX(v.created_at) FROM versions v WHERE v.recipe_id = r.id),
           r.updated_at
         ) AS last_reviewed_at,
         c.id AS country_id, c.code AS country_code, c.slug AS country_slug,
         c.name_en AS country_name_en, c.name_fa AS country_name_fa,
         c.flag_emoji AS country_flag_emoji,
         rg.id AS region_id, rg.slug AS region_slug,
         rg.name_en AS region_name_en, rg.name_fa AS region_name_fa,
         cat.id AS category_id, cat.slug AS category_slug,
         cat.name_en AS category_name_en, cat.name_fa AS category_name_fa,
         cat.description_en AS category_description_en,
         cat.description_fa AS category_description_fa
    FROM recipes r
    LEFT JOIN countries c ON c.id = r.country_id
    LEFT JOIN regions rg ON rg.id = r.region_id
    LEFT JOIN categories cat ON cat.id = r.category_id
   WHERE r.slug = ?
     AND r.status = 'published'
     AND r.deleted_at IS NULL
   LIMIT 1
`;

const INGREDIENTS_SELECT = `
  SELECT id, position, name_en, name_fa, quantity, unit, density_g_per_ml,
         category, notes_en, notes_fa, is_optional, allergens
    FROM ingredients
   WHERE recipe_id = ?
   ORDER BY position ASC, id ASC
`;

const STEPS_SELECT = `
  SELECT id, position, instruction_en, instruction_fa, duration_minutes,
         tip_en, tip_fa, safety_note_en, safety_note_fa
    FROM steps
   WHERE recipe_id = ?
   ORDER BY position ASC, id ASC
`;

const TAGS_SELECT = `
  SELECT t.id, t.slug, t.name_en, t.name_fa, t.kind
    FROM recipe_tags rt
    JOIN tags t ON t.id = rt.tag_id
   WHERE rt.recipe_id = ?
   ORDER BY t.slug ASC, t.id ASC
`;

const TRANSLATIONS_SELECT = `
  SELECT locale, name, description, cultural_background, status
    FROM recipe_translations
   WHERE recipe_id = ?
     AND status = 'approved'
   ORDER BY locale ASC
`;

const RATINGS_SELECT = `
  SELECT food_rating, tutorial_rating
    FROM ratings
   WHERE recipe_id = ?
`;

/** Aggregates 1-5 ratings for one dimension into a complete bucket map. */
export function buildRatingDistribution(
  values: readonly (number | null)[],
): RatingDistribution {
  const counts: Record<1 | 2 | 3 | 4 | 5, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const star = Math.trunc(value);
    if (star < 1 || star > 5) continue;
    counts[star as 1 | 2 | 3 | 4 | 5] += 1;
  }
  return Object.freeze(counts);
}

export class RecipeDetailRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * Loads a published, non-deleted recipe aggregate by exact slug.
   * Returns `null` for unknown, unpublished, deleted or malformed slugs.
   */
  findPublishedBySlug(slug: unknown): RecipeDetailAggregate | null {
    const key = typeof slug === 'string' ? slug.trim() : '';
    if (key === '') return null;

    const recipe = this.db
      .prepare(RECIPE_SELECT)
      .get(key) as unknown as RecipeDetailRecipeRow | undefined;
    if (recipe === undefined) return null;

    const recipeId = Number(recipe.id);
    const ingredients = this.db
      .prepare(INGREDIENTS_SELECT)
      .all(recipeId) as unknown as RecipeDetailIngredientRow[];
    const steps = this.db
      .prepare(STEPS_SELECT)
      .all(recipeId) as unknown as RecipeDetailStepRow[];
    const tags = this.db
      .prepare(TAGS_SELECT)
      .all(recipeId) as unknown as RecipeDetailTagRow[];
    const translations = this.db
      .prepare(TRANSLATIONS_SELECT)
      .all(recipeId) as unknown as RecipeDetailTranslationRow[];
    const ratings = this.db
      .prepare(RATINGS_SELECT)
      .all(recipeId) as unknown as RecipeDetailRatingRow[];

    return Object.freeze({
      recipe,
      ingredients: Object.freeze(ingredients),
      steps: Object.freeze(steps),
      tags: Object.freeze(tags),
      translations: Object.freeze(translations),
      foodDistribution: buildRatingDistribution(
        ratings.map((row) => row.food_rating),
      ),
      tutorialDistribution: buildRatingDistribution(
        ratings.map((row) => row.tutorial_rating),
      ),
    });
  }
}
