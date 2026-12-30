/**
 * Meal-plan -> shopping-list generator (PRD section 17.2).
 *
 * Turns the meal-plan output for a date range into a persisted shopping list:
 *
 *   1. The plan payload is validated and only entries inside the requested
 *      `[from, to]` range (defaulting to the plan's own range) are selected.
 *   2. Servings are summed per recipe across the range, so a recipe cooked on
 *      several days is added once with the combined servings rather than once
 *      per day.
 *   3. `ShoppingRepository` scales every recipe's ingredients to those summed
 *      servings, and its aggregated view merges duplicate ingredient lines
 *      (same normalized ingredient, canonical unit and category) by summing
 *      quantities, producing duplicate-free grouped lines.
 *
 * The resulting list is marked `sourceType: 'meal_plan'` with the distinct
 * recipe ids as provenance. If a recipe referenced by the plan cannot be
 * resolved, the partially created list is removed and the error is rethrown,
 * so a failed generation never leaves an orphan or half-built list behind.
 */
import type { LocaleCode } from '../../i18n/locale.ts';
import {
  ShoppingError,
  type ShoppingList,
  type ShoppingListView,
  type ShoppingRepository,
} from '../../repositories/shopping.repository.ts';
import {
  aggregatePlanRecipeServings,
  selectMealPlanEntries,
  type AggregatedPlanRecipe,
  type MealPlanDateRange,
} from './plan.ts';

export interface GenerateMealPlanShoppingListInput {
  /** Owner of the created shopping list. */
  readonly userId: string;
  /** Meal plan payload (manual or AI-generated); validated before use. */
  readonly plan: unknown;
  /** First day to cover, `YYYY-MM-DD`; defaults to the plan start date. */
  readonly from?: string;
  /** Last day to cover, `YYYY-MM-DD`; defaults to the plan end date. */
  readonly to?: string;
  /** Optional list title; defaults to `Meal plan: <plan title>`. */
  readonly title?: string;
  /** Locale used to resolve localized recipe/ingredient names. */
  readonly locale?: LocaleCode;
}

export interface MealPlanShoppingListResult {
  readonly list: ShoppingList;
  /** Aggregated, category-grouped view with duplicate-free lines. */
  readonly view: ShoppingListView;
  /** Inclusive date range the list covers. */
  readonly range: MealPlanDateRange & {
    readonly dates: readonly string[];
    readonly days: number;
    readonly coveredDates: readonly string[];
  };
  /** Recipes added, with the summed servings used for scaling. */
  readonly recipes: readonly AggregatedPlanRecipe[];
  /** Entry accounting for transparency. */
  readonly entries: {
    readonly included: number;
    readonly excluded: number;
  };
}

function normalizeRequest(
  input: GenerateMealPlanShoppingListInput,
): GenerateMealPlanShoppingListInput {
  if (typeof input !== 'object' || input === null) {
    throw new ShoppingError('INVALID_INPUT', 'A meal-plan request is required.');
  }
  if (typeof input.userId !== 'string' || input.userId.trim() === '') {
    throw new ShoppingError('INVALID_INPUT', 'userId must be a non-empty string.');
  }
  if (input.title !== undefined && typeof input.title !== 'string') {
    throw new ShoppingError('INVALID_INPUT', 'title must be a string when provided.');
  }
  return input;
}

/**
 * Creates a shopping list from a meal plan for `[from, to]` (inclusive).
 *
 * The plan payload is normalized/validated; invalid plans throw
 * `MealPlanError` before anything is written. Recipe resolution failures throw
 * `ShoppingError` after rolling back the new list.
 */
export function generateMealPlanShoppingList(
  repo: ShoppingRepository,
  input: GenerateMealPlanShoppingListInput,
): MealPlanShoppingListResult {
  const request = normalizeRequest(input);
  const userId = request.userId.trim();
  const locale: LocaleCode = request.locale === 'fa' ? 'fa' : 'en';

  const selection = selectMealPlanEntries(request.plan, {
    ...(request.from === undefined ? {} : { from: request.from }),
    ...(request.to === undefined ? {} : { to: request.to }),
  });
  const recipes = aggregatePlanRecipeServings(selection.entries);

  const title =
    request.title !== undefined && request.title.trim() !== ''
      ? request.title.trim()
      : `Meal plan: ${selection.plan.title}`;

  const list = repo.createList(userId, {
    title,
    sourceType: 'meal_plan',
    sourceRecipeIds: recipes.map((recipe) => recipe.recipeId),
  });

  try {
    for (const recipe of recipes) {
      repo.addRecipe(userId, list.id, recipe.recipeId, {
        servings: recipe.servings,
        locale,
      });
    }
    const view = repo.getListView(userId, list.id);
    if (view === null) {
      throw new ShoppingError(
        'LIST_NOT_FOUND',
        'The generated shopping list could not be read back.',
      );
    }
    return {
      list: view.list,
      view,
      range: {
        from: selection.range.from,
        to: selection.range.to,
        dates: selection.dates,
        days: selection.dates.length,
        coveredDates: selection.coveredDates,
      },
      recipes,
      entries: {
        included: selection.entries.length,
        excluded: selection.excludedEntries.length,
      },
    };
  } catch (error) {
    // Roll back the partially populated list so failures are atomic.
    try {
      repo.deleteList(userId, list.id);
    } catch {
      // Cleanup failure must not mask the original error.
    }
    throw error;
  }
}

/** Alias for callers that name the operation after the meal-plan domain. */
export const buildMealPlanShoppingList = generateMealPlanShoppingList;
