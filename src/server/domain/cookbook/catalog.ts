/**
 * Recipe catalogue read port used by the cookbook surface.
 *
 * The cookbook stores only recipe ids. To render favourites, collections,
 * exports and the print view with readable titles, ratings and content, the
 * surface asks a `RecipeCatalog` for a `RecipeSummary`.
 *
 * Two implementations ship with this module:
 *  - `MapRecipeCatalog` — an in-memory catalogue for tests and offline tools.
 *  - `DatabaseRecipeCatalog` — reads the migrated `recipes`, `ingredients` and
 *    `steps` tables through `node:sqlite`. When those tables are absent (for
 *    example in an isolated cookbook test database) it returns `null` instead
 *    of throwing, so callers fall back to the recipe id as the title.
 *
 * This module only reads; it never opens a connection and never writes.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { LocaleCode } from '../../i18n/locale.ts';

/** Read-only summary of one recipe, localized for a single locale. */
export interface RecipeSummary {
  id: string;
  slug: string | null;
  title: string;
  description: string | null;
  country: string | null;
  category: string | null;
  difficulty: string | null;
  totalTimeMinutes: number | null;
  servings: number | null;
  /** Average food rating in the 0..5 range, or null when unrated. */
  rating: number | null;
  ratingCount: number | null;
  ingredients: string[];
  steps: string[];
}

/** Input accepted when building a `RecipeSummary` for the in-memory catalog. */
export interface RecipeSummaryInput {
  id: string;
  slug?: string | null;
  title: string;
  description?: string | null;
  country?: string | null;
  category?: string | null;
  difficulty?: string | null;
  totalTimeMinutes?: number | null;
  servings?: number | null;
  rating?: number | null;
  ratingCount?: number | null;
  ingredients?: readonly string[];
  steps?: readonly string[];
}

/** Read port the cookbook surface uses to resolve recipe ids. */
export interface RecipeCatalog {
  getRecipe(recipeId: string, locale: LocaleCode): RecipeSummary | null;
}

/** Normalises optional summary input into a fully populated record. */
export function makeRecipeSummary(input: RecipeSummaryInput): RecipeSummary {
  return {
    id: input.id,
    slug: input.slug ?? null,
    title: input.title,
    description: input.description ?? null,
    country: input.country ?? null,
    category: input.category ?? null,
    difficulty: input.difficulty ?? null,
    totalTimeMinutes: input.totalTimeMinutes ?? null,
    servings: input.servings ?? null,
    rating: input.rating ?? null,
    ratingCount: input.ratingCount ?? null,
    ingredients: [...(input.ingredients ?? [])],
    steps: [...(input.steps ?? [])],
  };
}

/** In-memory catalogue keyed by recipe id. Locale is ignored. */
export class MapRecipeCatalog implements RecipeCatalog {
  private readonly recipes: Map<string, RecipeSummary>;

  constructor(entries: Iterable<RecipeSummaryInput | RecipeSummary> = []) {
    this.recipes = new Map();
    for (const entry of entries) {
      const summary = makeRecipeSummary(entry);
      this.recipes.set(summary.id, summary);
    }
  }

  getRecipe(recipeId: string): RecipeSummary | null {
    return this.recipes.get(recipeId) ?? null;
  }

  has(recipeId: string): boolean {
    return this.recipes.has(recipeId);
  }

  get size(): number {
    return this.recipes.size;
  }
}

/** An always-empty catalogue for callers that only need recipe ids. */
export const EMPTY_RECIPE_CATALOG: RecipeCatalog = Object.freeze({
  getRecipe(): RecipeSummary | null {
    return null;
  },
});

interface RecipeRow {
  id: number | string;
  slug: string | null;
  name_en: string;
  name_fa: string;
  description_en: string | null;
  description_fa: string | null;
  difficulty: string | null;
  total_minutes: number | null;
  servings: number | null;
  food_rating_avg: number | null;
  food_rating_count: number | null;
  category_name_en: string | null;
  category_name_fa: string | null;
}

interface NamedRow {
  name_en: string;
  name_fa: string;
}

interface StepRow {
  instruction_en: string;
  instruction_fa: string;
}

function pickLocalized(locale: LocaleCode, en: string | null, fa: string | null): string {
  const primary = locale === 'fa' ? fa : en;
  const fallback = locale === 'fa' ? en : fa;
  if (primary !== null && primary !== undefined && primary.trim() !== '') return primary;
  return fallback ?? '';
}

/**
 * Catalogue backed by the migrated Cookella database. Tables are checked
 * lazily; a database without recipe tables simply resolves nothing.
 */
export class DatabaseRecipeCatalog implements RecipeCatalog {
  private readonly db: DatabaseSync;
  private hasRecipes: boolean | null = null;
  private hasIngredients: boolean | null = null;
  private hasSteps: boolean | null = null;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private tableExists(name: string): boolean {
    try {
      const row = this.db
        .prepare(
          `SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?`,
        )
        .get(name) as { present: number } | undefined;
      return row !== undefined;
    } catch {
      return false;
    }
  }

  private numericId(recipeId: string): number | null {
    if (!/^\d+$/.test(recipeId)) return null;
    const value = Number(recipeId);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }

  getRecipe(recipeId: string, locale: LocaleCode): RecipeSummary | null {
    if (typeof recipeId !== 'string' || recipeId.trim() === '') return null;
    if (this.hasRecipes === null) this.hasRecipes = this.tableExists('recipes');
    if (!this.hasRecipes) return null;
    const numeric = this.numericId(recipeId);
    if (numeric === null) return null;

    let row: RecipeRow | undefined;
    try {
      row = this.db
        .prepare(
          `SELECT r.id, r.slug, r.name_en, r.name_fa, r.description_en,
                  r.description_fa, r.difficulty, r.total_minutes, r.servings,
                  r.food_rating_avg, r.food_rating_count,
                  c.name_en AS category_name_en, c.name_fa AS category_name_fa
             FROM recipes r
             LEFT JOIN categories c ON c.id = r.category_id
            WHERE r.id = ? AND r.deleted_at IS NULL`,
        )
        .get(numeric) as RecipeRow | undefined;
    } catch {
      return null;
    }
    if (row === undefined) return null;

    const ingredients: string[] = [];
    if (this.hasIngredients === null) this.hasIngredients = this.tableExists('ingredients');
    if (this.hasIngredients) {
      try {
        const rows = this.db
          .prepare(
            `SELECT name_en, name_fa FROM ingredients
              WHERE recipe_id = ? ORDER BY position ASC, id ASC`,
          )
          .all(numeric) as unknown as NamedRow[];
        for (const item of rows) {
          const name = pickLocalized(locale, item.name_en, item.name_fa);
          if (name !== '') ingredients.push(name);
        }
      } catch {
        // Missing or incompatible ingredient table: keep the recipe readable.
      }
    }

    const steps: string[] = [];
    if (this.hasSteps === null) this.hasSteps = this.tableExists('steps');
    if (this.hasSteps) {
      try {
        const rows = this.db
          .prepare(
            `SELECT instruction_en, instruction_fa FROM steps
              WHERE recipe_id = ? ORDER BY position ASC, id ASC`,
          )
          .all(numeric) as unknown as StepRow[];
        for (const item of rows) {
          const text = pickLocalized(locale, item.instruction_en, item.instruction_fa);
          if (text !== '') steps.push(text);
        }
      } catch {
        // Missing or incompatible step table: keep the recipe readable.
      }
    }

    const ratingValue = row.food_rating_avg === null ? null : Number(row.food_rating_avg);
    return {
      id: String(row.id),
      slug: row.slug,
      title: pickLocalized(locale, row.name_en, row.name_fa) || `Recipe ${row.id}`,
      description: pickLocalized(locale, row.description_en, row.description_fa) || null,
      country: null,
      category: pickLocalized(locale, row.category_name_en, row.category_name_fa) || null,
      difficulty: row.difficulty,
      totalTimeMinutes: row.total_minutes === null ? null : Number(row.total_minutes),
      servings: row.servings === null ? null : Number(row.servings),
      rating: ratingValue === null ? null : ratingValue,
      ratingCount:
        row.food_rating_count === null ? null : Number(row.food_rating_count),
      ingredients,
      steps,
    };
  }
}
