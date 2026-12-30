/**
 * SQLite repository for user-scoped shopping lists (PRD section 15).
 *
 * Owns every table and query behind:
 *  - creating, renaming, listing and deleting a user's shopping lists,
 *  - adding recipes whose ingredients are scaled to the requested servings,
 *  - adding free-text manual items (name, quantity, unit, category),
 *  - removing single items, marking items purchased and clearing only the
 *    purchased items,
 *  - reading an aggregated view where duplicate lines (same ingredient, same
 *    canonical unit, same category, same purchased state) are summed, and the
 *    aggregated lines are grouped by shopping category.
 *
 * The repository never opens its own connection: callers pass an open
 * `node:sqlite` `DatabaseSync` handle. It owns its own `user_shopping_*`
 * tables and creates them idempotently, so it works on a fresh database, on a
 * migrated Cookella database, and in isolated in-memory tests without
 * declaring foreign keys to the identity or recipe aggregates.
 *
 * Ownership is enforced in every query: list reads filter by `user_id`, list
 * mutations verify ownership first, and item mutations are scoped through the
 * owning list. A user can never read or mutate another user's list.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import type { LocaleCode } from '../i18n/locale.ts';
import {
  formatQuantity,
  getUnitLabel,
  normalizeUnit,
  scaleQuantity,
} from '../domain/units/conversion.ts';

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const SHOPPING_LISTS_TABLE = 'user_shopping_lists';
export const SHOPPING_ITEMS_TABLE = 'user_shopping_list_items';

/** Idempotent DDL for every shopping table and its lookup indexes. */
export const SHOPPING_DDL = `
CREATE TABLE IF NOT EXISTS ${SHOPPING_LISTS_TABLE} (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'manual'
    CHECK (source_type IN ('manual', 'recipe', 'recipes', 'meal_plan')),
  source_recipe_ids TEXT NOT NULL DEFAULT '[]',
  servings_multiplier REAL NOT NULL DEFAULT 1 CHECK (servings_multiplier > 0),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'completed', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_shopping_lists_user
  ON ${SHOPPING_LISTS_TABLE} (user_id, created_at);

CREATE TABLE IF NOT EXISTS ${SHOPPING_ITEMS_TABLE} (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL
    REFERENCES ${SHOPPING_LISTS_TABLE} (id) ON DELETE CASCADE,
  recipe_id TEXT,
  ingredient_key TEXT,
  name TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  unit TEXT NOT NULL DEFAULT 'g',
  density_g_per_ml REAL CHECK (density_g_per_ml IS NULL OR density_g_per_ml > 0),
  category TEXT NOT NULL DEFAULT 'other',
  is_purchased INTEGER NOT NULL DEFAULT 0 CHECK (is_purchased IN (0, 1)),
  purchased_at TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_shopping_items_list
  ON ${SHOPPING_ITEMS_TABLE} (list_id, position);
CREATE INDEX IF NOT EXISTS idx_user_shopping_items_category
  ON ${SHOPPING_ITEMS_TABLE} (category);
`;

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type ShoppingErrorCode =
  | 'INVALID_INPUT'
  | 'LIST_NOT_FOUND'
  | 'ITEM_NOT_FOUND'
  | 'RECIPE_NOT_FOUND'
  | 'INVALID_RECIPE';

/** Typed error raised for invalid shopping input or missing owned records. */
export class ShoppingError extends Error {
  readonly code: ShoppingErrorCode;

  constructor(code: ShoppingErrorCode, message: string) {
    super(message);
    this.name = 'ShoppingError';
    this.code = code;
  }
}

/** Type guard for errors raised intentionally by this module. */
export function isShoppingError(value: unknown): value is ShoppingError {
  return value instanceof ShoppingError;
}

/* -------------------------------------------------------------------------- */
/* Recipe catalogue read port                                                 */
/* -------------------------------------------------------------------------- */

/** One structured ingredient of a recipe, before serving scaling. */
export interface ShoppingRecipeIngredient {
  /** Optional stable key for the ingredient row, when known. */
  key?: string | null;
  name: string;
  quantity: number;
  unit: string;
  category?: string | null;
  /** Declared density in grams per millilitre, used by unit conversion. */
  densityGPerMl?: number | null;
}

/** Read-only recipe projection needed to build shopping-list lines. */
export interface ShoppingRecipe {
  id: string;
  title: string;
  /** Base number of servings the ingredient quantities refer to. */
  servings: number;
  ingredients: readonly ShoppingRecipeIngredient[];
}

/** Read port the shopping repository uses to resolve recipes. */
export interface ShoppingRecipeCatalog {
  getRecipe(recipeId: string, locale: LocaleCode): ShoppingRecipe | null;
}

/** Input accepted when building an in-memory recipe for the map catalogue. */
export interface ShoppingRecipeInput {
  id: string;
  title?: string;
  servings?: number;
  ingredients?: readonly ShoppingRecipeIngredient[];
}

/** In-memory catalogue for tests and offline tools. Locale is ignored. */
export class MapShoppingRecipeCatalog implements ShoppingRecipeCatalog {
  private readonly recipes = new Map<string, ShoppingRecipe>();

  constructor(recipes: readonly ShoppingRecipeInput[] = []) {
    for (const input of recipes) {
      this.recipes.set(input.id, {
        id: input.id,
        title: input.title ?? input.id,
        servings: input.servings ?? 2,
        ingredients: (input.ingredients ?? []).map((ingredient) => ({
          key: ingredient.key ?? null,
          name: ingredient.name,
          quantity: ingredient.quantity,
          unit: ingredient.unit,
          category: ingredient.category ?? 'other',
          densityGPerMl: ingredient.densityGPerMl ?? null,
        })),
      });
    }
  }

  getRecipe(recipeId: string): ShoppingRecipe | null {
    return this.recipes.get(recipeId) ?? null;
  }
}

interface RecipeRow {
  id: number | string;
  name_en: string;
  name_fa: string;
  servings: number;
}

interface IngredientRow {
  id: number | string;
  name_en: string;
  name_fa: string;
  quantity: number;
  unit: string;
  density_g_per_ml: number | null;
  category: string;
  is_optional: number;
}

/**
 * Reads recipes and their structured ingredients from the migrated Cookella
 * schema (`recipes` + `ingredients`). When those tables are absent (for
 * example in an isolated shopping test database) it returns `null` instead of
 * throwing, so callers can fall back to an injected catalogue.
 */
export class DatabaseShoppingRecipeCatalog implements ShoppingRecipeCatalog {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  getRecipe(recipeId: string, locale: LocaleCode): ShoppingRecipe | null {
    try {
      const recipe = this.db
        .prepare(
          `SELECT id, name_en, name_fa, servings FROM recipes WHERE id = ?`,
        )
        .get(recipeId) as RecipeRow | undefined;
      if (recipe === undefined) return null;
      const rows = this.db
        .prepare(
          `SELECT id, name_en, name_fa, quantity, unit, density_g_per_ml,
                  category, is_optional
             FROM ingredients
            WHERE recipe_id = ?
            ORDER BY position ASC, id ASC`,
        )
        .all(recipe.id) as unknown as IngredientRow[];
      const fa = locale === 'fa';
      return {
        id: String(recipe.id),
        title: fa ? recipe.name_fa : recipe.name_en,
        servings: Number(recipe.servings),
        ingredients: rows.map((row) => ({
          key: String(row.id),
          name: fa ? row.name_fa : row.name_en,
          quantity: Number(row.quantity),
          unit: row.unit,
          category: row.category,
          densityGPerMl:
            row.density_g_per_ml === null ? null : Number(row.density_g_per_ml),
        })),
      };
    } catch {
      return null;
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Public record types                                                        */
/* -------------------------------------------------------------------------- */

export type ShoppingSourceType = 'manual' | 'recipe' | 'recipes' | 'meal_plan';
export type ShoppingListStatus = 'active' | 'completed' | 'archived';

export interface ShoppingList {
  id: string;
  userId: string;
  title: string;
  sourceType: ShoppingSourceType;
  sourceRecipeIds: string[];
  servingsMultiplier: number;
  status: ShoppingListStatus;
  createdAt: string;
  updatedAt: string;
}

/** One stored shopping-list line (recipe-derived or manual). */
export interface ShoppingListItem {
  id: string;
  listId: string;
  recipeId: string | null;
  ingredientKey: string | null;
  name: string;
  quantity: number;
  unit: string;
  densityGPerMl: number | null;
  category: string;
  isPurchased: boolean;
  purchasedAt: string | null;
  position: number;
  createdAt: string;
}

/**
 * One aggregated line: every stored line with the same normalized ingredient
 * name, canonical unit, category and purchased state is merged into a single
 * entry whose quantity is the sum of its parts.
 */
export interface AggregatedShoppingItem {
  name: string;
  normalizedName: string;
  quantity: number;
  unit: string;
  category: string;
  isPurchased: boolean;
  /** Ids of the stored lines merged into this aggregated entry. */
  lineIds: string[];
  /** Distinct recipe ids contributing to this entry (manual lines excluded). */
  recipeIds: string[];
  lineCount: number;
}

export interface ShoppingListGroup {
  category: string;
  items: AggregatedShoppingItem[];
}

export interface ShoppingListView {
  list: ShoppingList;
  /** Aggregated lines in first-appearance order. */
  items: AggregatedShoppingItem[];
  /** Aggregated lines grouped by category in deterministic category order. */
  groups: ShoppingListGroup[];
  totals: {
    /** Number of stored lines merged into the aggregated entries. */
    lines: number;
    /** Number of aggregated entries. */
    items: number;
    purchased: number;
    remaining: number;
  };
}

export interface CreateShoppingListInput {
  title: string;
  sourceType?: ShoppingSourceType;
  sourceRecipeIds?: readonly string[];
  servingsMultiplier?: number;
}

export interface AddRecipeOptions {
  /** Target servings; defaults to the recipe's own base servings. */
  servings?: number;
  locale?: LocaleCode;
}

export interface AddManualItemInput {
  name: string;
  quantity?: number;
  unit?: string;
  category?: string;
}

export interface ShoppingRepositoryOptions {
  /** Clock used for every timestamp; injectable for deterministic tests. */
  now?: () => Date;
  /** Id generator for lists and items. */
  idFactory?: () => string;
  /** Recipe read port; defaults to reading the migrated recipe tables. */
  catalog?: ShoppingRecipeCatalog;
}

/* -------------------------------------------------------------------------- */
/* Row shapes                                                                 */
/* -------------------------------------------------------------------------- */

interface ShoppingListRow {
  id: string;
  user_id: string;
  title: string;
  source_type: string;
  source_recipe_ids: string;
  servings_multiplier: number;
  status: string;
  created_at: string;
  updated_at: string;
}

interface ShoppingItemRow {
  id: string;
  list_id: string;
  recipe_id: string | null;
  ingredient_key: string | null;
  name: string;
  quantity: number;
  unit: string;
  density_g_per_ml: number | null;
  category: string;
  is_purchased: number;
  purchased_at: string | null;
  position: number;
  created_at: string;
}

function parseRecipeIds(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === 'string');
  } catch {
    return [];
  }
}

function rowToList(row: ShoppingListRow): ShoppingList {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    sourceType: row.source_type as ShoppingSourceType,
    sourceRecipeIds: parseRecipeIds(row.source_recipe_ids),
    servingsMultiplier: Number(row.servings_multiplier),
    status: row.status as ShoppingListStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToItem(row: ShoppingItemRow): ShoppingListItem {
  return {
    id: row.id,
    listId: row.list_id,
    recipeId: row.recipe_id === null ? null : String(row.recipe_id),
    ingredientKey: row.ingredient_key,
    name: row.name,
    quantity: Number(row.quantity),
    unit: row.unit,
    densityGPerMl:
      row.density_g_per_ml === null ? null : Number(row.density_g_per_ml),
    category: row.category,
    isPurchased: Number(row.is_purchased) === 1,
    purchasedAt: row.purchased_at,
    position: Number(row.position),
    createdAt: row.created_at,
  };
}

/* -------------------------------------------------------------------------- */
/* Input normalization                                                        */
/* -------------------------------------------------------------------------- */

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ShoppingError('INVALID_INPUT', `${label} must be a non-empty string.`);
  }
  return value.trim();
}

function normalizeTitle(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ShoppingError('INVALID_INPUT', 'title must be a non-empty string.');
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new ShoppingError('INVALID_INPUT', 'title must be a non-empty string.');
  }
  if (trimmed.length > 160) {
    throw new ShoppingError('INVALID_INPUT', 'title must be at most 160 characters.');
  }
  return trimmed;
}

function normalizeName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ShoppingError('INVALID_INPUT', 'name must be a non-empty string.');
  }
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (trimmed === '') {
    throw new ShoppingError('INVALID_INPUT', 'name must be a non-empty string.');
  }
  if (trimmed.length > 200) {
    throw new ShoppingError('INVALID_INPUT', 'name must be at most 200 characters.');
  }
  return trimmed;
}

function normalizeUnitToken(value: unknown): string {
  if (value === undefined || value === null) return 'g';
  if (typeof value !== 'string') {
    throw new ShoppingError('INVALID_INPUT', 'unit must be a string when provided.');
  }
  const trimmed = value.trim();
  if (trimmed.length > 40) {
    throw new ShoppingError('INVALID_INPUT', 'unit must be at most 40 characters.');
  }
  return trimmed === '' ? 'g' : trimmed;
}

function normalizeCategory(value: unknown): string {
  if (value === undefined || value === null) return 'other';
  if (typeof value !== 'string') {
    throw new ShoppingError('INVALID_INPUT', 'category must be a string when provided.');
  }
  const trimmed = value.trim().toLowerCase();
  if (trimmed === '') return 'other';
  if (trimmed.length > 60) {
    throw new ShoppingError('INVALID_INPUT', 'category must be at most 60 characters.');
  }
  return trimmed;
}

function normalizeQuantity(value: unknown, label: string): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ShoppingError('INVALID_INPUT', `${label} must be a non-negative number.`);
  }
  return value;
}

function normalizePositive(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ShoppingError('INVALID_INPUT', `${label} must be a positive number.`);
  }
  return value;
}

function normalizeSourceType(value: unknown): ShoppingSourceType {
  if (value === undefined || value === null) return 'manual';
  if (
    value === 'manual' ||
    value === 'recipe' ||
    value === 'recipes' ||
    value === 'meal_plan'
  ) {
    return value;
  }
  throw new ShoppingError(
    'INVALID_INPUT',
    "sourceType must be one of 'manual', 'recipe', 'recipes' or 'meal_plan'.",
  );
}

function normalizeStatus(value: unknown): ShoppingListStatus {
  if (value === 'active' || value === 'completed' || value === 'archived') {
    return value;
  }
  throw new ShoppingError(
    'INVALID_INPUT',
    "status must be one of 'active', 'completed' or 'archived'.",
  );
}

function normalizeDensity(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

/* -------------------------------------------------------------------------- */
/* Aggregation                                                                */
/* -------------------------------------------------------------------------- */

/** Normalized ingredient name used as the aggregation key (case/space fold). */
export function normalizeShoppingName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\u064A/g, '\u06CC')
    .replace(/\u0643/g, '\u06A9')
    .replace(/\s+/g, ' ');
}

/** Canonical unit token: known units fold to their table key, others lowercase. */
export function canonicalShoppingUnit(unit: string): string {
  const normalized = normalizeUnit(unit);
  if (normalized.kind === 'unit') return normalized.key;
  if (normalized.kind === 'unitless') return '';
  return unit.trim().toLowerCase();
}

/** Orders categories deterministically, common grocery sections first. */
export const SHOPPING_CATEGORY_ORDER = [
  'produce',
  'protein',
  'seafood',
  'dairy',
  'grains',
  'bakery',
  'pantry',
  'spices',
  'condiments',
  'frozen',
  'beverages',
  'other',
] as const;

function categoryRank(category: string): number {
  const index = (SHOPPING_CATEGORY_ORDER as readonly string[]).indexOf(category);
  return index === -1 ? SHOPPING_CATEGORY_ORDER.length : index;
}

function cleanSum(value: number): number {
  return Number(value.toFixed(6));
}

/**
 * Merges stored lines into aggregated entries. Lines are merged only when
 * their normalized name, canonical unit, category and purchased state all
 * match, so a purchased line never silently absorbs an unpurchased one.
 * Purely functional: input order is preserved and the input is not mutated.
 */
export function aggregateShoppingItems(
  lines: readonly ShoppingListItem[],
): AggregatedShoppingItem[] {
  const merged = new Map<string, AggregatedShoppingItem>();
  for (const line of lines) {
    const normalizedName = normalizeShoppingName(line.name);
    const unitKey = canonicalShoppingUnit(line.unit);
    const key = [
      normalizedName,
      unitKey,
      line.category,
      line.isPurchased ? '1' : '0',
    ].join('\u0000');
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, {
        name: line.name,
        normalizedName,
        quantity: cleanSum(line.quantity),
        unit: line.unit,
        category: line.category,
        isPurchased: line.isPurchased,
        lineIds: [line.id],
        recipeIds: line.recipeId === null ? [] : [line.recipeId],
        lineCount: 1,
      });
      continue;
    }
    existing.quantity = cleanSum(existing.quantity + line.quantity);
    existing.lineIds.push(line.id);
    existing.lineCount += 1;
    if (line.recipeId !== null && !existing.recipeIds.includes(line.recipeId)) {
      existing.recipeIds.push(line.recipeId);
    }
  }
  return [...merged.values()];
}

/** Groups aggregated entries by category in deterministic category order. */
export function groupShoppingItemsByCategory(
  items: readonly AggregatedShoppingItem[],
): ShoppingListGroup[] {
  const groups = new Map<string, AggregatedShoppingItem[]>();
  for (const item of items) {
    const bucket = groups.get(item.category);
    if (bucket === undefined) {
      groups.set(item.category, [item]);
    } else {
      bucket.push(item);
    }
  }
  return [...groups.entries()]
    .map(([category, categoryItems]) => ({ category, items: categoryItems }))
    .sort((a, b) => {
      const rankDiff = categoryRank(a.category) - categoryRank(b.category);
      if (rankDiff !== 0) return rankDiff;
      return a.category.localeCompare(b.category);
    });
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Repository over an open `DatabaseSync` handle. Constructing it ensures the
 * shopping tables exist; it never opens its own connection.
 */
export class ShoppingRepository {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private readonly idFactory: () => string;
  private readonly catalog: ShoppingRecipeCatalog;

  constructor(db: DatabaseSync, options: ShoppingRepositoryOptions = {}) {
    this.db = db;
    this.clock = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.catalog = options.catalog ?? new DatabaseShoppingRecipeCatalog(db);
    this.db.exec(SHOPPING_DDL);
  }

  private nowIso(): string {
    return this.clock().toISOString();
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Rollback failure must not mask the original error.
      }
      throw error;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Lists                                                                  */
  /* ---------------------------------------------------------------------- */

  /** Creates an empty shopping list owned by `userId`. */
  createList(userId: string, input: CreateShoppingListInput): ShoppingList {
    const owner = requireId(userId, 'userId');
    if (input === null || typeof input !== 'object') {
      throw new ShoppingError('INVALID_INPUT', 'Shopping list input must be an object.');
    }
    const title = normalizeTitle(input.title);
    const sourceType = normalizeSourceType(input.sourceType);
    const recipeIds: string[] = [];
    if (input.sourceRecipeIds !== undefined) {
      if (!Array.isArray(input.sourceRecipeIds)) {
        throw new ShoppingError('INVALID_INPUT', 'sourceRecipeIds must be an array.');
      }
      for (const recipeId of input.sourceRecipeIds) {
        const id = requireId(recipeId, 'sourceRecipeIds[]');
        if (!recipeIds.includes(id)) recipeIds.push(id);
      }
    }
    const servingsMultiplier =
      input.servingsMultiplier === undefined
        ? 1
        : normalizePositive(input.servingsMultiplier, 'servingsMultiplier');
    const id = this.idFactory();
    const ts = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO ${SHOPPING_LISTS_TABLE}
           (id, user_id, title, source_type, source_recipe_ids,
            servings_multiplier, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(
        id,
        owner,
        title,
        sourceType,
        JSON.stringify(recipeIds),
        servingsMultiplier,
        ts,
        ts,
      );
    return {
      id,
      userId: owner,
      title,
      sourceType,
      sourceRecipeIds: recipeIds,
      servingsMultiplier,
      status: 'active',
      createdAt: ts,
      updatedAt: ts,
    };
  }

  /** Returns the list when it exists and belongs to `userId`, else `null`. */
  getList(userId: string, listId: string): ShoppingList | null {
    const owner = requireId(userId, 'userId');
    const id = requireId(listId, 'listId');
    const row = this.db
      .prepare(
        `SELECT * FROM ${SHOPPING_LISTS_TABLE} WHERE id = ? AND user_id = ?`,
      )
      .get(id, owner) as ShoppingListRow | undefined;
    return row === undefined ? null : rowToList(row);
  }

  private requireList(userId: string, listId: string): ShoppingList {
    const list = this.getList(userId, listId);
    if (list === null) {
      throw new ShoppingError(
        'LIST_NOT_FOUND',
        'Shopping list was not found for this user.',
      );
    }
    return list;
  }

  /** Lists a user's shopping lists, most recently updated first. */
  listLists(userId: string): ShoppingList[] {
    const owner = requireId(userId, 'userId');
    const rows = this.db
      .prepare(
        `SELECT * FROM ${SHOPPING_LISTS_TABLE}
          WHERE user_id = ?
          ORDER BY updated_at DESC, created_at DESC, rowid DESC`,
      )
      .all(owner) as unknown as ShoppingListRow[];
    return rows.map(rowToList);
  }

  /** Renames an owned list; throws `LIST_NOT_FOUND` for other users' lists. */
  renameList(userId: string, listId: string, title: string): ShoppingList {
    const owner = requireId(userId, 'userId');
    const id = requireId(listId, 'listId');
    const nextTitle = normalizeTitle(title);
    const current = this.requireList(owner, id);
    const updatedAt = this.nowIso();
    this.db
      .prepare(
        `UPDATE ${SHOPPING_LISTS_TABLE}
            SET title = ?, updated_at = ?
          WHERE id = ? AND user_id = ?`,
      )
      .run(nextTitle, updatedAt, id, owner);
    return { ...current, title: nextTitle, updatedAt };
  }

  /** Updates the lifecycle status of an owned list. */
  setListStatus(
    userId: string,
    listId: string,
    status: ShoppingListStatus,
  ): ShoppingList {
    const owner = requireId(userId, 'userId');
    const id = requireId(listId, 'listId');
    const nextStatus = normalizeStatus(status);
    const current = this.requireList(owner, id);
    const updatedAt = this.nowIso();
    this.db
      .prepare(
        `UPDATE ${SHOPPING_LISTS_TABLE}
            SET status = ?, updated_at = ?
          WHERE id = ? AND user_id = ?`,
      )
      .run(nextStatus, updatedAt, id, owner);
    return { ...current, status: nextStatus, updatedAt };
  }

  /** Deletes an owned list and all of its items; `false` when not owned. */
  deleteList(userId: string, listId: string): boolean {
    const owner = requireId(userId, 'userId');
    const id = requireId(listId, 'listId');
    return this.transaction(() => {
      const owned = this.db
        .prepare(
          `SELECT 1 AS present FROM ${SHOPPING_LISTS_TABLE}
            WHERE id = ? AND user_id = ?`,
        )
        .get(id, owner) as { present: number } | undefined;
      if (owned === undefined) return false;
      this.db
        .prepare(`DELETE FROM ${SHOPPING_ITEMS_TABLE} WHERE list_id = ?`)
        .run(id);
      const result = this.db
        .prepare(
          `DELETE FROM ${SHOPPING_LISTS_TABLE} WHERE id = ? AND user_id = ?`,
        )
        .run(id, owner);
      return Number(result.changes) > 0;
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Recipe-derived lines                                                   */
  /* ---------------------------------------------------------------------- */

  /**
   * Adds a recipe's ingredients to an owned list, scaled from the recipe's
   * base servings to `options.servings` (default: base servings) and rounded
   * with the shared unit conversion table. Re-adding the same recipe replaces
   * that recipe's previous lines so it never duplicates its own ingredients.
   * Lines are stored per ingredient; aggregation happens on read.
   */
  addRecipe(
    userId: string,
    listId: string,
    recipeId: string,
    options: AddRecipeOptions = {},
  ): ShoppingListItem[] {
    const owner = requireId(userId, 'userId');
    const id = requireId(listId, 'listId');
    const recipeKey = requireId(recipeId, 'recipeId');
    if (options === null || typeof options !== 'object') {
      throw new ShoppingError('INVALID_INPUT', 'Recipe options must be an object.');
    }
    const locale: LocaleCode = options.locale === 'fa' ? 'fa' : 'en';
    if (options.servings !== undefined) {
      normalizePositive(options.servings, 'servings');
    }

    return this.transaction(() => {
      const list = this.requireList(owner, id);
      const recipe = this.catalog.getRecipe(recipeKey, locale);
      if (recipe === null) {
        throw new ShoppingError(
          'RECIPE_NOT_FOUND',
          'Recipe was not found in the catalogue.',
        );
      }
      if (
        typeof recipe.servings !== 'number' ||
        !Number.isFinite(recipe.servings) ||
        recipe.servings <= 0
      ) {
        throw new ShoppingError(
          'INVALID_RECIPE',
          'Recipe must declare a positive base serving count.',
        );
      }
      const targetServings = options.servings ?? recipe.servings;
      const ts = this.nowIso();

      this.db
        .prepare(
          `DELETE FROM ${SHOPPING_ITEMS_TABLE}
            WHERE list_id = ? AND recipe_id = ?`,
        )
        .run(id, recipeKey);

      const startPosition = this.nextPosition(id);
      const insert = this.db.prepare(
        `INSERT INTO ${SHOPPING_ITEMS_TABLE}
           (id, list_id, recipe_id, ingredient_key, name, quantity, unit,
            density_g_per_ml, category, is_purchased, purchased_at, position,
            created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
      );
      const added: ShoppingListItem[] = [];
      let offset = 0;
      for (const ingredient of recipe.ingredients) {
        if (typeof ingredient.name !== 'string' || ingredient.name.trim() === '') {
          continue;
        }
        const name = ingredient.name.trim().replace(/\s+/g, ' ');
        const unit = normalizeUnitToken(ingredient.unit);
        const baseQuantity =
          typeof ingredient.quantity === 'number' &&
          Number.isFinite(ingredient.quantity) &&
          ingredient.quantity >= 0
            ? ingredient.quantity
            : 0;
        const quantity =
          scaleQuantity(baseQuantity, unit, recipe.servings, targetServings) ?? 0;
        const category = normalizeCategory(ingredient.category);
        const density = normalizeDensity(ingredient.densityGPerMl);
        const itemId = this.idFactory();
        const position = startPosition + offset;
        offset += 1;
        insert.run(
          itemId,
          id,
          recipeKey,
          ingredient.key ?? null,
          name,
          quantity,
          unit,
          density,
          category,
          position,
          ts,
        );
        added.push({
          id: itemId,
          listId: id,
          recipeId: recipeKey,
          ingredientKey: ingredient.key ?? null,
          name,
          quantity,
          unit,
          densityGPerMl: density,
          category,
          isPurchased: false,
          purchasedAt: null,
          position,
          createdAt: ts,
        });
      }

      const sourceRecipeIds = list.sourceRecipeIds.includes(recipeKey)
        ? list.sourceRecipeIds
        : [...list.sourceRecipeIds, recipeKey];
      // A list generated from a meal plan keeps its provenance even though it
      // now contains multiple recipe lines; other lists switch to 'recipe' or
      // 'recipes' as before.
      const sourceType: ShoppingSourceType =
        list.sourceType === 'meal_plan'
          ? 'meal_plan'
          : sourceRecipeIds.length > 1
            ? 'recipes'
            : 'recipe';
      this.db
        .prepare(
          `UPDATE ${SHOPPING_LISTS_TABLE}
              SET source_type = ?, source_recipe_ids = ?, updated_at = ?
            WHERE id = ? AND user_id = ?`,
        )
        .run(sourceType, JSON.stringify(sourceRecipeIds), ts, id, owner);
      return added;
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Manual lines                                                           */
  /* ---------------------------------------------------------------------- */

  /** Appends a free-text manual item to an owned list. */
  addManualItem(
    userId: string,
    listId: string,
    input: AddManualItemInput,
  ): ShoppingListItem {
    const owner = requireId(userId, 'userId');
    const id = requireId(listId, 'listId');
    if (input === null || typeof input !== 'object') {
      throw new ShoppingError('INVALID_INPUT', 'Manual item input must be an object.');
    }
    const name = normalizeName(input.name);
    const quantity = normalizeQuantity(input.quantity, 'quantity');
    const unit = normalizeUnitToken(input.unit);
    const category = normalizeCategory(input.category);
    return this.transaction(() => {
      this.requireList(owner, id);
      const ts = this.nowIso();
      const itemId = this.idFactory();
      const position = this.nextPosition(id);
      this.db
        .prepare(
          `INSERT INTO ${SHOPPING_ITEMS_TABLE}
             (id, list_id, recipe_id, ingredient_key, name, quantity, unit,
              density_g_per_ml, category, is_purchased, purchased_at, position,
              created_at)
           VALUES (?, ?, NULL, NULL, ?, ?, ?, NULL, ?, 0, NULL, ?, ?)`,
        )
        .run(itemId, id, name, quantity, unit, category, position, ts);
      this.db
        .prepare(
          `UPDATE ${SHOPPING_LISTS_TABLE}
              SET updated_at = ?
            WHERE id = ? AND user_id = ?`,
        )
        .run(ts, id, owner);
      return {
        id: itemId,
        listId: id,
        recipeId: null,
        ingredientKey: null,
        name,
        quantity,
        unit,
        densityGPerMl: null,
        category,
        isPurchased: false,
        purchasedAt: null,
        position,
        createdAt: ts,
      };
    });
  }

  private nextPosition(listId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(position), -1) AS max_position
           FROM ${SHOPPING_ITEMS_TABLE}
          WHERE list_id = ?`,
      )
      .get(listId) as { max_position: number } | undefined;
    return row === undefined ? 0 : Number(row.max_position) + 1;
  }

  /* ---------------------------------------------------------------------- */
  /* Raw reads and item mutations                                           */
  /* ---------------------------------------------------------------------- */

  private listItemsByListId(listId: string): ShoppingListItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${SHOPPING_ITEMS_TABLE}
          WHERE list_id = ?
          ORDER BY position ASC, rowid ASC`,
      )
      .all(listId) as unknown as ShoppingItemRow[];
    return rows.map(rowToItem);
  }

  /** Lists a list's stored lines in position order. Non-owned ids yield []. */
  listItems(userId: string, listId: string): ShoppingListItem[] {
    const owner = requireId(userId, 'userId');
    const id = requireId(listId, 'listId');
    if (this.getList(owner, id) === null) return [];
    return this.listItemsByListId(id);
  }

  /** Returns one stored line when it belongs to the user's list, else `null`. */
  getItem(userId: string, listId: string, itemId: string): ShoppingListItem | null {
    const owner = requireId(userId, 'userId');
    const id = requireId(listId, 'listId');
    const itemKey = requireId(itemId, 'itemId');
    const row = this.db
      .prepare(
        `SELECT i.* FROM ${SHOPPING_ITEMS_TABLE} i
           JOIN ${SHOPPING_LISTS_TABLE} l ON l.id = i.list_id
          WHERE i.id = ? AND i.list_id = ? AND l.user_id = ?`,
      )
      .get(itemKey, id, owner) as ShoppingItemRow | undefined;
    return row === undefined ? null : rowToItem(row);
  }

  private requireItem(
    userId: string,
    listId: string,
    itemId: string,
  ): ShoppingListItem {
    const item = this.getItem(userId, listId, itemId);
    if (item === null) {
      throw new ShoppingError(
        'ITEM_NOT_FOUND',
        'Shopping list item was not found for this user.',
      );
    }
    return item;
  }

  private touchList(listId: string, userId: string, ts: string): void {
    this.db
      .prepare(
        `UPDATE ${SHOPPING_LISTS_TABLE}
            SET updated_at = ?
          WHERE id = ? AND user_id = ?`,
      )
      .run(ts, listId, userId);
  }

  /** Removes one stored line from an owned list; `false` when not found. */
  removeItem(userId: string, listId: string, itemId: string): boolean {
    const owner = requireId(userId, 'userId');
    const id = requireId(listId, 'listId');
    const itemKey = requireId(itemId, 'itemId');
    return this.transaction(() => {
      const owned = this.getList(owner, id);
      if (owned === null) return false;
      const result = this.db
        .prepare(
          `DELETE FROM ${SHOPPING_ITEMS_TABLE} WHERE id = ? AND list_id = ?`,
        )
        .run(itemKey, id);
      const removed = Number(result.changes) > 0;
      if (removed) this.touchList(id, owner, this.nowIso());
      return removed;
    });
  }

  /**
   * Marks one stored line purchased or unpurchased. Setting the same state
   * twice is idempotent (the original purchase timestamp is kept). Throws
   * `ITEM_NOT_FOUND` when the line is not part of an owned list.
   */
  setPurchased(
    userId: string,
    listId: string,
    itemId: string,
    purchased: boolean,
  ): ShoppingListItem {
    const owner = requireId(userId, 'userId');
    const id = requireId(listId, 'listId');
    const itemKey = requireId(itemId, 'itemId');
    if (typeof purchased !== 'boolean') {
      throw new ShoppingError('INVALID_INPUT', 'purchased must be a boolean.');
    }
    return this.transaction(() => {
      const current = this.requireItem(owner, id, itemKey);
      if (current.isPurchased === purchased) return current;
      const ts = this.nowIso();
      this.db
        .prepare(
          `UPDATE ${SHOPPING_ITEMS_TABLE}
              SET is_purchased = ?, purchased_at = ?
            WHERE id = ? AND list_id = ?`,
        )
        .run(purchased ? 1 : 0, purchased ? ts : null, itemKey, id);
      this.touchList(id, owner, ts);
      return {
        ...current,
        isPurchased: purchased,
        purchasedAt: purchased ? ts : null,
      };
    });
  }

  /**
   * Deletes only the purchased lines of an owned list and returns how many
   * were removed. Unpurchased lines are left untouched.
   */
  clearPurchased(userId: string, listId: string): number {
    const owner = requireId(userId, 'userId');
    const id = requireId(listId, 'listId');
    return this.transaction(() => {
      this.requireList(owner, id);
      const result = this.db
        .prepare(
          `DELETE FROM ${SHOPPING_ITEMS_TABLE}
            WHERE list_id = ? AND is_purchased = 1`,
        )
        .run(id);
      const removed = Number(result.changes);
      if (removed > 0) this.touchList(id, owner, this.nowIso());
      return removed;
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Aggregated view                                                        */
  /* ---------------------------------------------------------------------- */

  /**
   * Returns the aggregated, category-grouped view of an owned list, or `null`
   * when the list does not exist for this user. Duplicate ingredient lines
   * are summed; purchased and unpurchased lines stay separate.
   */
  getListView(userId: string, listId: string): ShoppingListView | null {
    const list = this.getList(userId, listId);
    if (list === null) return null;
    const lines = this.listItemsByListId(list.id);
    const items = aggregateShoppingItems(lines);
    const groups = groupShoppingItemsByCategory(items);
    const purchased = items.filter((item) => item.isPurchased).length;
    return {
      list,
      items,
      groups,
      totals: {
        lines: lines.length,
        items: items.length,
        purchased,
        remaining: items.length - purchased,
      },
    };
  }
}
