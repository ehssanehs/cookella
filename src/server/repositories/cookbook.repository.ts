/**
 * SQLite repository for the personal cookbook (PRD section 16).
 *
 * Owns every table and query behind:
 *  - favourites (idempotent add, remove, list),
 *  - custom collections with a contiguous, user-controlled item ordering,
 *  - private per-user-per-recipe notes,
 *  - mark-cooked records and the cooking history,
 *  - saved AI-generated recipes carrying their generation job reference and
 *    an explicit AI-generated flag,
 *  - export payload assembly for printing / data export.
 *
 * The repository never opens its own connection: callers pass an open
 * `node:sqlite` `DatabaseSync` handle, and tables are created idempotently so
 * the repository works on a fresh database as well as on an existing Cookella
 * connection. It does not declare foreign keys to `users` or `recipes` so it
 * stays usable in isolation before those aggregates exist.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const COOKBOOK_FAVORITES_TABLE = 'cookbook_favorites';
export const COOKBOOK_COLLECTIONS_TABLE = 'cookbook_collections';
export const COOKBOOK_COLLECTION_ITEMS_TABLE = 'cookbook_collection_items';
export const COOKBOOK_NOTES_TABLE = 'cookbook_notes';
export const COOKBOOK_HISTORY_TABLE = 'cookbook_cooking_history';
export const COOKBOOK_SAVED_AI_TABLE = 'cookbook_saved_ai_recipes';

/** Idempotent DDL for every cookbook table and its lookup indexes. */
export const COOKBOOK_DDL = `
CREATE TABLE IF NOT EXISTS ${COOKBOOK_FAVORITES_TABLE} (
  user_id TEXT NOT NULL,
  recipe_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, recipe_id)
);
CREATE INDEX IF NOT EXISTS idx_cookbook_favorites_user
  ON ${COOKBOOK_FAVORITES_TABLE} (user_id, created_at);

CREATE TABLE IF NOT EXISTS ${COOKBOOK_COLLECTIONS_TABLE} (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private', 'shared')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cookbook_collections_user
  ON ${COOKBOOK_COLLECTIONS_TABLE} (user_id, created_at);

CREATE TABLE IF NOT EXISTS ${COOKBOOK_COLLECTION_ITEMS_TABLE} (
  collection_id TEXT NOT NULL
    REFERENCES ${COOKBOOK_COLLECTIONS_TABLE} (id) ON DELETE CASCADE,
  recipe_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (collection_id, recipe_id)
);
CREATE INDEX IF NOT EXISTS idx_cookbook_collection_items_order
  ON ${COOKBOOK_COLLECTION_ITEMS_TABLE} (collection_id, position);

CREATE TABLE IF NOT EXISTS ${COOKBOOK_NOTES_TABLE} (
  user_id TEXT NOT NULL,
  recipe_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, recipe_id)
);

CREATE TABLE IF NOT EXISTS ${COOKBOOK_HISTORY_TABLE} (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  recipe_id TEXT NOT NULL,
  cooked_at TEXT NOT NULL,
  personal_rating INTEGER
    CHECK (personal_rating IS NULL OR (personal_rating BETWEEN 1 AND 5)),
  servings REAL,
  notes TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cookbook_history_user
  ON ${COOKBOOK_HISTORY_TABLE} (user_id, cooked_at DESC);

CREATE TABLE IF NOT EXISTS ${COOKBOOK_SAVED_AI_TABLE} (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  generation_job_id TEXT NOT NULL,
  recipe_id TEXT,
  title TEXT NOT NULL,
  locale TEXT,
  snapshot_json TEXT NOT NULL,
  ai_generated INTEGER NOT NULL DEFAULT 1 CHECK (ai_generated = 1),
  created_at TEXT NOT NULL,
  UNIQUE (user_id, generation_job_id)
);
CREATE INDEX IF NOT EXISTS idx_cookbook_saved_ai_user
  ON ${COOKBOOK_SAVED_AI_TABLE} (user_id, created_at);
`;

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type CookbookErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_RATING'
  | 'INVALID_POSITION'
  | 'INVALID_REORDER'
  | 'COLLECTION_NOT_FOUND';

/** Typed error raised for invalid cookbook input or missing owned records. */
export class CookbookError extends Error {
  readonly code: CookbookErrorCode;

  constructor(code: CookbookErrorCode, message: string) {
    super(message);
    this.name = 'CookbookError';
    this.code = code;
  }
}

/** Type guard for errors raised intentionally by this module. */
export function isCookbookError(value: unknown): value is CookbookError {
  return value instanceof CookbookError;
}

/* -------------------------------------------------------------------------- */
/* Public record types                                                        */
/* -------------------------------------------------------------------------- */

export interface FavoriteRecord {
  userId: string;
  recipeId: string;
  createdAt: string;
}

export type CollectionVisibility = 'private' | 'shared';

export interface Collection {
  id: string;
  userId: string;
  name: string;
  description: string | null;
  visibility: CollectionVisibility;
  createdAt: string;
  updatedAt: string;
}

export interface CollectionItem {
  collectionId: string;
  recipeId: string;
  position: number;
  addedAt: string;
}

export interface CollectionWithItems {
  collection: Collection;
  items: CollectionItem[];
}

export interface NoteRecord {
  userId: string;
  recipeId: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface MarkCookedInput {
  /** Personal 1-5 star rating for this cooking attempt, if given. */
  personalRating?: number | null;
  /** Servings actually prepared, if given. */
  servings?: number | null;
  /** Free-form personal outcome note. */
  notes?: string | null;
  /** Override for the cooking timestamp (defaults to the injected clock). */
  cookedAt?: string | Date;
}

export interface CookingHistoryEntry {
  id: string;
  userId: string;
  recipeId: string;
  cookedAt: string;
  personalRating: number | null;
  servings: number | null;
  notes: string | null;
  createdAt: string;
}

export interface SaveAiGeneratedRecipeInput {
  /** Reference to the completed AI generation job that produced the recipe. */
  generationJobId: string;
  /** Optional published recipe id if the draft was later materialised. */
  recipeId?: string | null;
  title: string;
  locale?: string | null;
  /** Structured recipe content or generation payload (JSON-serialisable). */
  snapshot: unknown;
}

export interface SavedAiRecipe {
  id: string;
  userId: string;
  generationJobId: string;
  recipeId: string | null;
  title: string;
  locale: string | null;
  snapshot: unknown;
  aiGenerated: true;
  createdAt: string;
}

export interface CreateCollectionInput {
  name: string;
  description?: string | null;
  visibility?: CollectionVisibility;
}

export interface UpdateCollectionInput {
  name?: string;
  description?: string | null;
  visibility?: CollectionVisibility;
}

export interface HistoryListOptions {
  recipeId?: string;
  limit?: number;
  offset?: number;
}

export interface CookbookExportOptions {
  /** Restrict exported entries to these recipe ids, when provided. */
  recipeIds?: readonly string[];
  /** Restrict exported collections to these collection ids, when provided. */
  collectionIds?: readonly string[];
}

export interface ExportedCollection extends Collection {
  items: CollectionItem[];
}

export interface CookbookExportPayload {
  schemaVersion: 1;
  exportedAt: string;
  userId: string;
  favorites: FavoriteRecord[];
  collections: ExportedCollection[];
  notes: NoteRecord[];
  cookingHistory: CookingHistoryEntry[];
  savedAiRecipes: SavedAiRecipe[];
  totals: {
    favorites: number;
    collections: number;
    collectionItems: number;
    notes: number;
    cookingHistory: number;
    savedAiRecipes: number;
  };
}

export interface CookbookRepositoryOptions {
  /** Clock used for every timestamp; injectable for deterministic tests. */
  now?: () => Date;
  /** Id generator for collections, history entries and saved AI recipes. */
  idFactory?: () => string;
}

/* -------------------------------------------------------------------------- */
/* Row shapes                                                                 */
/* -------------------------------------------------------------------------- */

interface FavoriteRow {
  user_id: string;
  recipe_id: string;
  created_at: string;
}

interface CollectionRow {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  visibility: string;
  created_at: string;
  updated_at: string;
}

interface CollectionItemRow {
  collection_id: string;
  recipe_id: string;
  position: number;
  added_at: string;
}

interface NoteRow {
  user_id: string;
  recipe_id: string;
  body: string;
  created_at: string;
  updated_at: string;
}

interface HistoryRow {
  id: string;
  user_id: string;
  recipe_id: string;
  cooked_at: string;
  personal_rating: number | null;
  servings: number | null;
  notes: string | null;
  created_at: string;
}

interface SavedAiRow {
  id: string;
  user_id: string;
  generation_job_id: string;
  recipe_id: string | null;
  title: string;
  locale: string | null;
  snapshot_json: string;
  ai_generated: number;
  created_at: string;
}

function rowToFavorite(row: FavoriteRow): FavoriteRecord {
  return {
    userId: row.user_id,
    recipeId: row.recipe_id,
    createdAt: row.created_at,
  };
}

function rowToCollection(row: CollectionRow): Collection {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    description: row.description,
    visibility: row.visibility as CollectionVisibility,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToCollectionItem(row: CollectionItemRow): CollectionItem {
  return {
    collectionId: row.collection_id,
    recipeId: row.recipe_id,
    position: Number(row.position),
    addedAt: row.added_at,
  };
}

function rowToNote(row: NoteRow): NoteRecord {
  return {
    userId: row.user_id,
    recipeId: row.recipe_id,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToHistory(row: HistoryRow): CookingHistoryEntry {
  return {
    id: row.id,
    userId: row.user_id,
    recipeId: row.recipe_id,
    cookedAt: row.cooked_at,
    personalRating: row.personal_rating === null ? null : Number(row.personal_rating),
    servings: row.servings === null ? null : Number(row.servings),
    notes: row.notes,
    createdAt: row.created_at,
  };
}

function rowToSavedAi(row: SavedAiRow): SavedAiRecipe {
  let snapshot: unknown = null;
  try {
    snapshot = JSON.parse(row.snapshot_json);
  } catch {
    snapshot = null;
  }
  return {
    id: row.id,
    userId: row.user_id,
    generationJobId: row.generation_job_id,
    recipeId: row.recipe_id,
    title: row.title,
    locale: row.locale,
    snapshot,
    aiGenerated: true,
    createdAt: row.created_at,
  };
}

/* -------------------------------------------------------------------------- */
/* Input normalisation                                                        */
/* -------------------------------------------------------------------------- */

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CookbookError('INVALID_INPUT', `${label} must be a non-empty string.`);
  }
  return value;
}

function normalizeName(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new CookbookError('INVALID_INPUT', `${label} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new CookbookError('INVALID_INPUT', `${label} must be a non-empty string.`);
  }
  if (trimmed.length > 200) {
    throw new CookbookError('INVALID_INPUT', `${label} must be at most 200 characters.`);
  }
  return trimmed;
}

function normalizeOptionalText(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new CookbookError('INVALID_INPUT', `${label} must be a string when provided.`);
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function normalizeVisibility(value: unknown): CollectionVisibility {
  if (value === undefined || value === null) return 'private';
  if (value === 'private' || value === 'shared') return value;
  throw new CookbookError(
    'INVALID_INPUT',
    "visibility must be either 'private' or 'shared'.",
  );
}

function normalizePersonalRating(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 5
  ) {
    throw new CookbookError(
      'INVALID_RATING',
      'personalRating must be an integer between 1 and 5.',
    );
  }
  return value;
}

function normalizeServings(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new CookbookError('INVALID_INPUT', 'servings must be a positive number.');
  }
  return value;
}

function normalizeDate(value: unknown, label: string): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new CookbookError('INVALID_INPUT', `${label} is not a valid date.`);
    }
    return value.toISOString();
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  throw new CookbookError('INVALID_INPUT', `${label} is not a valid date.`);
}

function normalizePosition(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    throw new CookbookError(
      'INVALID_POSITION',
      `position must be an integer between 0 and ${max}.`,
    );
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Repository over an open `DatabaseSync` handle. Constructing it ensures the
 * cookbook tables exist; it never opens its own connection.
 */
export class CookbookRepository {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private readonly idFactory: () => string;

  constructor(db: DatabaseSync, options: CookbookRepositoryOptions = {}) {
    this.db = db;
    this.clock = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.db.exec(COOKBOOK_DDL);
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
  /* Favourites                                                             */
  /* ---------------------------------------------------------------------- */

  /** Adds a favourite. Adding an existing favourite is idempotent. */
  addFavorite(userId: string, recipeId: string): FavoriteRecord {
    const owner = requireId(userId, 'userId');
    const recipe = requireId(recipeId, 'recipeId');
    this.db
      .prepare(
        `INSERT OR IGNORE INTO ${COOKBOOK_FAVORITES_TABLE}
           (user_id, recipe_id, created_at)
         VALUES (?, ?, ?)`,
      )
      .run(owner, recipe, this.nowIso());
    const row = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_FAVORITES_TABLE}
          WHERE user_id = ? AND recipe_id = ?`,
      )
      .get(owner, recipe) as FavoriteRow | undefined;
    if (row === undefined) {
      throw new CookbookError('INVALID_INPUT', 'Favorite could not be stored.');
    }
    return rowToFavorite(row);
  }

  /** Returns the favourite for this user/recipe pair, or `null`. */
  getFavorite(userId: string, recipeId: string): FavoriteRecord | null {
    const owner = requireId(userId, 'userId');
    const recipe = requireId(recipeId, 'recipeId');
    const row = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_FAVORITES_TABLE}
          WHERE user_id = ? AND recipe_id = ?`,
      )
      .get(owner, recipe) as FavoriteRow | undefined;
    return row === undefined ? null : rowToFavorite(row);
  }

  isFavorite(userId: string, recipeId: string): boolean {
    const owner = requireId(userId, 'userId');
    const recipe = requireId(recipeId, 'recipeId');
    const row = this.db
      .prepare(
        `SELECT 1 AS present FROM ${COOKBOOK_FAVORITES_TABLE}
          WHERE user_id = ? AND recipe_id = ?`,
      )
      .get(owner, recipe) as { present: number } | undefined;
    return row !== undefined;
  }

  /** Removes a favourite; returns `true` when a row was deleted. */
  removeFavorite(userId: string, recipeId: string): boolean {
    const owner = requireId(userId, 'userId');
    const recipe = requireId(recipeId, 'recipeId');
    const result = this.db
      .prepare(
        `DELETE FROM ${COOKBOOK_FAVORITES_TABLE}
          WHERE user_id = ? AND recipe_id = ?`,
      )
      .run(owner, recipe);
    return Number(result.changes) > 0;
  }

  /** Lists a user's favourites newest first. */
  listFavorites(userId: string): FavoriteRecord[] {
    const owner = requireId(userId, 'userId');
    const rows = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_FAVORITES_TABLE}
          WHERE user_id = ?
          ORDER BY created_at DESC, rowid DESC`,
      )
      .all(owner) as unknown as FavoriteRow[];
    return rows.map(rowToFavorite);
  }

  countFavorites(userId: string): number {
    const owner = requireId(userId, 'userId');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM ${COOKBOOK_FAVORITES_TABLE}
          WHERE user_id = ?`,
      )
      .get(owner) as { count: number } | undefined;
    return row === undefined ? 0 : Number(row.count);
  }

  /* ---------------------------------------------------------------------- */
  /* Collections                                                            */
  /* ---------------------------------------------------------------------- */

  createCollection(userId: string, input: CreateCollectionInput): Collection {
    const owner = requireId(userId, 'userId');
    if (input === null || typeof input !== 'object') {
      throw new CookbookError('INVALID_INPUT', 'Collection input must be an object.');
    }
    const name = normalizeName(input.name, 'name');
    const description = normalizeOptionalText(input.description, 'description');
    const visibility = normalizeVisibility(input.visibility);
    const id = this.idFactory();
    const ts = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO ${COOKBOOK_COLLECTIONS_TABLE}
           (id, user_id, name, description, visibility, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, owner, name, description, visibility, ts, ts);
    return {
      id,
      userId: owner,
      name,
      description,
      visibility,
      createdAt: ts,
      updatedAt: ts,
    };
  }

  /** Returns the collection when it exists and belongs to the user. */
  getCollection(userId: string, collectionId: string): Collection | null {
    const owner = requireId(userId, 'userId');
    const id = requireId(collectionId, 'collectionId');
    const row = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_COLLECTIONS_TABLE}
          WHERE id = ? AND user_id = ?`,
      )
      .get(id, owner) as CollectionRow | undefined;
    return row === undefined ? null : rowToCollection(row);
  }

  private requireCollection(userId: string, collectionId: string): Collection {
    const collection = this.getCollection(userId, collectionId);
    if (collection === null) {
      throw new CookbookError(
        'COLLECTION_NOT_FOUND',
        'Collection was not found for this user.',
      );
    }
    return collection;
  }

  /** Lists a user's collections oldest first. */
  listCollections(userId: string): Collection[] {
    const owner = requireId(userId, 'userId');
    const rows = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_COLLECTIONS_TABLE}
          WHERE user_id = ?
          ORDER BY created_at ASC, rowid ASC`,
      )
      .all(owner) as unknown as CollectionRow[];
    return rows.map(rowToCollection);
  }

  renameCollection(
    userId: string,
    collectionId: string,
    name: string,
  ): Collection {
    const nextName = normalizeName(name, 'name');
    return this.updateCollection(userId, collectionId, { name: nextName });
  }

  updateCollection(
    userId: string,
    collectionId: string,
    patch: UpdateCollectionInput,
  ): Collection {
    const owner = requireId(userId, 'userId');
    const id = requireId(collectionId, 'collectionId');
    if (patch === null || typeof patch !== 'object') {
      throw new CookbookError('INVALID_INPUT', 'Collection patch must be an object.');
    }
    const current = this.requireCollection(owner, id);
    const name =
      patch.name === undefined ? current.name : normalizeName(patch.name, 'name');
    const description =
      patch.description === undefined
        ? current.description
        : normalizeOptionalText(patch.description, 'description');
    const visibility =
      patch.visibility === undefined
        ? current.visibility
        : normalizeVisibility(patch.visibility);
    const updatedAt = this.nowIso();
    this.db
      .prepare(
        `UPDATE ${COOKBOOK_COLLECTIONS_TABLE}
            SET name = ?, description = ?, visibility = ?, updated_at = ?
          WHERE id = ? AND user_id = ?`,
      )
      .run(name, description, visibility, updatedAt, id, owner);
    return {
      ...current,
      name,
      description,
      visibility,
      updatedAt,
    };
  }

  /** Deletes a collection and all of its items; returns `true` if removed. */
  deleteCollection(userId: string, collectionId: string): boolean {
    const owner = requireId(userId, 'userId');
    const id = requireId(collectionId, 'collectionId');
    return this.transaction(() => {
      const owned = this.db
        .prepare(
          `SELECT 1 AS present FROM ${COOKBOOK_COLLECTIONS_TABLE}
            WHERE id = ? AND user_id = ?`,
        )
        .get(id, owner) as { present: number } | undefined;
      if (owned === undefined) return false;
      this.db
        .prepare(
          `DELETE FROM ${COOKBOOK_COLLECTION_ITEMS_TABLE}
            WHERE collection_id = ?`,
        )
        .run(id);
      const result = this.db
        .prepare(
          `DELETE FROM ${COOKBOOK_COLLECTIONS_TABLE}
            WHERE id = ? AND user_id = ?`,
        )
        .run(id, owner);
      return Number(result.changes) > 0;
    });
  }

  /**
   * Adds a recipe to an owned collection. Already-present recipes are left
   * untouched (idempotent). Without `position` the item is appended; with a
   * position between 0 and the current item count, later items shift down by
   * one so positions remain contiguous from 0.
   */
  addRecipeToCollection(
    userId: string,
    collectionId: string,
    recipeId: string,
    position?: number,
  ): CollectionItem {
    const owner = requireId(userId, 'userId');
    const id = requireId(collectionId, 'collectionId');
    const recipe = requireId(recipeId, 'recipeId');
    return this.transaction(() => {
      this.requireCollection(owner, id);
      const existing = this.db
        .prepare(
          `SELECT * FROM ${COOKBOOK_COLLECTION_ITEMS_TABLE}
            WHERE collection_id = ? AND recipe_id = ?`,
        )
        .get(id, recipe) as CollectionItemRow | undefined;
      if (existing !== undefined) return rowToCollectionItem(existing);

      const current = this.db
        .prepare(
          `SELECT * FROM ${COOKBOOK_COLLECTION_ITEMS_TABLE}
            WHERE collection_id = ?
            ORDER BY position ASC, rowid ASC`,
        )
        .all(id) as unknown as CollectionItemRow[];
      const index =
        position === undefined
          ? current.length
          : normalizePosition(position, current.length);
      const ts = this.nowIso();
      if (index < current.length) {
        this.db
          .prepare(
            `UPDATE ${COOKBOOK_COLLECTION_ITEMS_TABLE}
                SET position = position + 1
              WHERE collection_id = ? AND position >= ?`,
          )
          .run(id, index);
      }
      this.db
        .prepare(
          `INSERT INTO ${COOKBOOK_COLLECTION_ITEMS_TABLE}
             (collection_id, recipe_id, position, added_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(id, recipe, index, ts);
      this.db
        .prepare(
          `UPDATE ${COOKBOOK_COLLECTIONS_TABLE}
              SET updated_at = ?
            WHERE id = ? AND user_id = ?`,
        )
        .run(ts, id, owner);
      return { collectionId: id, recipeId: recipe, position: index, addedAt: ts };
    });
  }

  /** Lists a collection's items in position order. Non-owned ids yield []. */
  listCollectionItems(userId: string, collectionId: string): CollectionItem[] {
    const owner = requireId(userId, 'userId');
    const id = requireId(collectionId, 'collectionId');
    if (this.getCollection(owner, id) === null) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_COLLECTION_ITEMS_TABLE}
          WHERE collection_id = ?
          ORDER BY position ASC, rowid ASC`,
      )
      .all(id) as unknown as CollectionItemRow[];
    return rows.map(rowToCollectionItem);
  }

  /** Returns the collection together with its ordered items, or `null`. */
  getCollectionWithItems(
    userId: string,
    collectionId: string,
  ): CollectionWithItems | null {
    const collection = this.getCollection(userId, collectionId);
    if (collection === null) return null;
    return {
      collection,
      items: this.listCollectionItems(userId, collectionId),
    };
  }

  /**
   * Replaces the collection's item order with `orderedRecipeIds`. The array
   * must contain every current item exactly once; positions are rewritten to
   * 0..n-1.
   */
  reorderCollection(
    userId: string,
    collectionId: string,
    orderedRecipeIds: readonly string[],
  ): CollectionItem[] {
    const owner = requireId(userId, 'userId');
    const id = requireId(collectionId, 'collectionId');
    if (!Array.isArray(orderedRecipeIds)) {
      throw new CookbookError('INVALID_REORDER', 'orderedRecipeIds must be an array.');
    }
    return this.transaction(() => {
      this.requireCollection(owner, id);
      const currentRows = this.db
        .prepare(
          `SELECT * FROM ${COOKBOOK_COLLECTION_ITEMS_TABLE}
            WHERE collection_id = ?
            ORDER BY position ASC, rowid ASC`,
        )
        .all(id) as unknown as CollectionItemRow[];
      const currentIds = currentRows.map((row) => row.recipe_id);
      const uniqueNext = new Set<string>();
      for (const value of orderedRecipeIds) {
        if (typeof value !== 'string' || value.trim() === '') {
          throw new CookbookError(
            'INVALID_REORDER',
            'orderedRecipeIds must contain non-empty recipe ids.',
          );
        }
        if (uniqueNext.has(value)) {
          throw new CookbookError(
            'INVALID_REORDER',
            'orderedRecipeIds must not contain duplicates.',
          );
        }
        uniqueNext.add(value);
      }
      const sameSet =
        uniqueNext.size === currentIds.length &&
        currentIds.every((recipeId) => uniqueNext.has(recipeId));
      if (!sameSet) {
        throw new CookbookError(
          'INVALID_REORDER',
          'orderedRecipeIds must list exactly the recipes currently in the collection.',
        );
      }
      const ts = this.nowIso();
      const update = this.db.prepare(
        `UPDATE ${COOKBOOK_COLLECTION_ITEMS_TABLE}
            SET position = ?
          WHERE collection_id = ? AND recipe_id = ?`,
      );
      orderedRecipeIds.forEach((recipeId, index) => {
        update.run(index, id, recipeId);
      });
      this.db
        .prepare(
          `UPDATE ${COOKBOOK_COLLECTIONS_TABLE}
              SET updated_at = ?
            WHERE id = ? AND user_id = ?`,
        )
        .run(ts, id, owner);
      return orderedRecipeIds.map((recipeId, index) => {
        const row = currentRows.find((candidate) => candidate.recipe_id === recipeId);
        return {
          collectionId: id,
          recipeId,
          position: index,
          addedAt: row === undefined ? ts : row.added_at,
        };
      });
    });
  }

  /**
   * Removes one recipe from an owned collection and compacts the remaining
   * positions. Returns `true` when an item was removed.
   */
  removeRecipeFromCollection(
    userId: string,
    collectionId: string,
    recipeId: string,
  ): boolean {
    const owner = requireId(userId, 'userId');
    const id = requireId(collectionId, 'collectionId');
    const recipe = requireId(recipeId, 'recipeId');
    return this.transaction(() => {
      this.requireCollection(owner, id);
      const existing = this.db
        .prepare(
          `SELECT * FROM ${COOKBOOK_COLLECTION_ITEMS_TABLE}
            WHERE collection_id = ? AND recipe_id = ?`,
        )
        .get(id, recipe) as CollectionItemRow | undefined;
      if (existing === undefined) return false;
      this.db
        .prepare(
          `DELETE FROM ${COOKBOOK_COLLECTION_ITEMS_TABLE}
            WHERE collection_id = ? AND recipe_id = ?`,
        )
        .run(id, recipe);
      this.db
        .prepare(
          `UPDATE ${COOKBOOK_COLLECTION_ITEMS_TABLE}
              SET position = position - 1
            WHERE collection_id = ? AND position > ?`,
        )
        .run(id, Number(existing.position));
      this.db
        .prepare(
          `UPDATE ${COOKBOOK_COLLECTIONS_TABLE}
              SET updated_at = ?
            WHERE id = ? AND user_id = ?`,
        )
        .run(this.nowIso(), id, owner);
      return true;
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Notes (private per user + recipe)                                      */
  /* ---------------------------------------------------------------------- */

  /** Creates or updates the user's private note for a recipe. */
  setNote(userId: string, recipeId: string, body: string): NoteRecord {
    const owner = requireId(userId, 'userId');
    const recipe = requireId(recipeId, 'recipeId');
    if (typeof body !== 'string') {
      throw new CookbookError('INVALID_INPUT', 'Note body must be a string.');
    }
    const trimmed = body.trim();
    if (trimmed === '') {
      throw new CookbookError('INVALID_INPUT', 'Note body must not be empty.');
    }
    if (trimmed.length > 20000) {
      throw new CookbookError(
        'INVALID_INPUT',
        'Note body must be at most 20000 characters.',
      );
    }
    const ts = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO ${COOKBOOK_NOTES_TABLE}
           (user_id, recipe_id, body, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id, recipe_id)
         DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
      )
      .run(owner, recipe, trimmed, ts, ts);
    const note = this.getNote(owner, recipe);
    if (note === null) {
      throw new CookbookError('INVALID_INPUT', 'Note could not be stored.');
    }
    return note;
  }

  /** Returns this user's note for the recipe, or `null` for anyone else's. */
  getNote(userId: string, recipeId: string): NoteRecord | null {
    const owner = requireId(userId, 'userId');
    const recipe = requireId(recipeId, 'recipeId');
    const row = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_NOTES_TABLE}
          WHERE user_id = ? AND recipe_id = ?`,
      )
      .get(owner, recipe) as NoteRow | undefined;
    return row === undefined ? null : rowToNote(row);
  }

  /** Lists a user's notes, most recently updated first. */
  listNotes(userId: string): NoteRecord[] {
    const owner = requireId(userId, 'userId');
    const rows = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_NOTES_TABLE}
          WHERE user_id = ?
          ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(owner) as unknown as NoteRow[];
    return rows.map(rowToNote);
  }

  deleteNote(userId: string, recipeId: string): boolean {
    const owner = requireId(userId, 'userId');
    const recipe = requireId(recipeId, 'recipeId');
    const result = this.db
      .prepare(
        `DELETE FROM ${COOKBOOK_NOTES_TABLE}
          WHERE user_id = ? AND recipe_id = ?`,
      )
      .run(owner, recipe);
    return Number(result.changes) > 0;
  }

  /* ---------------------------------------------------------------------- */
  /* Cooking history                                                        */
  /* ---------------------------------------------------------------------- */

  /**
   * Appends a cooking-history entry for the recipe with the current timestamp
   * (or an explicit `cookedAt`) and an optional personal rating.
   */
  markCooked(
    userId: string,
    recipeId: string,
    input: MarkCookedInput = {},
  ): CookingHistoryEntry {
    const owner = requireId(userId, 'userId');
    const recipe = requireId(recipeId, 'recipeId');
    if (input === null || typeof input !== 'object') {
      throw new CookbookError('INVALID_INPUT', 'markCooked input must be an object.');
    }
    const personalRating = normalizePersonalRating(input.personalRating);
    const servings = normalizeServings(input.servings);
    const notes = normalizeOptionalText(input.notes, 'notes');
    const createdAt = this.nowIso();
    const cookedAt =
      input.cookedAt === undefined
        ? createdAt
        : normalizeDate(input.cookedAt, 'cookedAt');
    const id = this.idFactory();
    this.db
      .prepare(
        `INSERT INTO ${COOKBOOK_HISTORY_TABLE}
           (id, user_id, recipe_id, cooked_at, personal_rating, servings, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, owner, recipe, cookedAt, personalRating, servings, notes, createdAt);
    return {
      id,
      userId: owner,
      recipeId: recipe,
      cookedAt,
      personalRating,
      servings,
      notes,
      createdAt,
    };
  }

  /** Returns a single history entry when it belongs to the user. */
  getCookingHistoryEntry(
    userId: string,
    entryId: string,
  ): CookingHistoryEntry | null {
    const owner = requireId(userId, 'userId');
    const id = requireId(entryId, 'entryId');
    const row = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_HISTORY_TABLE}
          WHERE id = ? AND user_id = ?`,
      )
      .get(id, owner) as HistoryRow | undefined;
    return row === undefined ? null : rowToHistory(row);
  }

  /** Lists a user's cooking history newest cooked first. */
  listCookingHistory(
    userId: string,
    options: HistoryListOptions = {},
  ): CookingHistoryEntry[] {
    const owner = requireId(userId, 'userId');
    if (options === null || typeof options !== 'object') {
      throw new CookbookError('INVALID_INPUT', 'History options must be an object.');
    }
    const clauses = ['user_id = ?'];
    const params: Array<string | number> = [owner];
    if (options.recipeId !== undefined) {
      clauses.push('recipe_id = ?');
      params.push(requireId(options.recipeId, 'options.recipeId'));
    }
    let limit = -1;
    if (options.limit !== undefined) {
      if (
        typeof options.limit !== 'number' ||
        !Number.isInteger(options.limit) ||
        options.limit < 0
      ) {
        throw new CookbookError(
          'INVALID_INPUT',
          'options.limit must be a non-negative integer.',
        );
      }
      limit = options.limit;
    }
    let offset = 0;
    if (options.offset !== undefined) {
      if (
        typeof options.offset !== 'number' ||
        !Number.isInteger(options.offset) ||
        options.offset < 0
      ) {
        throw new CookbookError(
          'INVALID_INPUT',
          'options.offset must be a non-negative integer.',
        );
      }
      offset = options.offset;
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_HISTORY_TABLE}
          WHERE ${clauses.join(' AND ')}
          ORDER BY cooked_at DESC, rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as HistoryRow[];
    return rows.map(rowToHistory);
  }

  countTimesCooked(userId: string, recipeId: string): number {
    const owner = requireId(userId, 'userId');
    const recipe = requireId(recipeId, 'recipeId');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM ${COOKBOOK_HISTORY_TABLE}
          WHERE user_id = ? AND recipe_id = ?`,
      )
      .get(owner, recipe) as { count: number } | undefined;
    return row === undefined ? 0 : Number(row.count);
  }

  deleteCookingHistoryEntry(userId: string, entryId: string): boolean {
    const owner = requireId(userId, 'userId');
    const id = requireId(entryId, 'entryId');
    const result = this.db
      .prepare(
        `DELETE FROM ${COOKBOOK_HISTORY_TABLE}
          WHERE id = ? AND user_id = ?`,
      )
      .run(id, owner);
    return Number(result.changes) > 0;
  }

  /* ---------------------------------------------------------------------- */
  /* Saved AI-generated recipes                                             */
  /* ---------------------------------------------------------------------- */

  /**
   * Saves an AI-generated recipe draft together with the generation job that
   * produced it. The record is always flagged `aiGenerated: true`. Saving the
   * same generation job again for the same user is idempotent and returns the
   * original record.
   */
  saveAiGeneratedRecipe(
    userId: string,
    input: SaveAiGeneratedRecipeInput,
  ): SavedAiRecipe {
    const owner = requireId(userId, 'userId');
    if (input === null || typeof input !== 'object') {
      throw new CookbookError('INVALID_INPUT', 'Saved AI recipe input must be an object.');
    }
    const generationJobId = requireId(input.generationJobId, 'generationJobId');
    const title = normalizeName(input.title, 'title');
    const recipeId =
      input.recipeId === undefined || input.recipeId === null
        ? null
        : requireId(input.recipeId, 'recipeId');
    const locale = normalizeOptionalText(input.locale, 'locale');
    let snapshotJson: string;
    try {
      snapshotJson = JSON.stringify(input.snapshot === undefined ? null : input.snapshot);
    } catch {
      throw new CookbookError(
        'INVALID_INPUT',
        'snapshot must be JSON-serialisable.',
      );
    }
    if (typeof snapshotJson !== 'string') {
      throw new CookbookError(
        'INVALID_INPUT',
        'snapshot must be JSON-serialisable.',
      );
    }
    const existing = this.getSavedAiRecipeByJob(owner, generationJobId);
    if (existing !== null) return existing;

    const id = this.idFactory();
    const ts = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO ${COOKBOOK_SAVED_AI_TABLE}
           (id, user_id, generation_job_id, recipe_id, title, locale,
            snapshot_json, ai_generated, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(id, owner, generationJobId, recipeId, title, locale, snapshotJson, ts);
    const saved = this.getSavedAiRecipe(owner, id);
    if (saved === null) {
      throw new CookbookError('INVALID_INPUT', 'Saved AI recipe could not be stored.');
    }
    return saved;
  }

  getSavedAiRecipe(userId: string, savedRecipeId: string): SavedAiRecipe | null {
    const owner = requireId(userId, 'userId');
    const id = requireId(savedRecipeId, 'savedRecipeId');
    const row = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_SAVED_AI_TABLE}
          WHERE id = ? AND user_id = ?`,
      )
      .get(id, owner) as SavedAiRow | undefined;
    return row === undefined ? null : rowToSavedAi(row);
  }

  getSavedAiRecipeByJob(
    userId: string,
    generationJobId: string,
  ): SavedAiRecipe | null {
    const owner = requireId(userId, 'userId');
    const job = requireId(generationJobId, 'generationJobId');
    const row = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_SAVED_AI_TABLE}
          WHERE user_id = ? AND generation_job_id = ?`,
      )
      .get(owner, job) as SavedAiRow | undefined;
    return row === undefined ? null : rowToSavedAi(row);
  }

  /** Lists a user's saved AI recipes newest first. */
  listSavedAiRecipes(userId: string): SavedAiRecipe[] {
    const owner = requireId(userId, 'userId');
    const rows = this.db
      .prepare(
        `SELECT * FROM ${COOKBOOK_SAVED_AI_TABLE}
          WHERE user_id = ?
          ORDER BY created_at DESC, rowid DESC`,
      )
      .all(owner) as unknown as SavedAiRow[];
    return rows.map(rowToSavedAi);
  }

  deleteSavedAiRecipe(userId: string, savedRecipeId: string): boolean {
    const owner = requireId(userId, 'userId');
    const id = requireId(savedRecipeId, 'savedRecipeId');
    const result = this.db
      .prepare(
        `DELETE FROM ${COOKBOOK_SAVED_AI_TABLE}
          WHERE id = ? AND user_id = ?`,
      )
      .run(id, owner);
    return Number(result.changes) > 0;
  }

  /* ---------------------------------------------------------------------- */
  /* Export payload assembly                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * Assembles a complete, JSON-serialisable export for one user. Optional
   * `recipeIds` / `collectionIds` filters allow exporting a selected subset
   * for printing or download. When a recipe filter is applied without an
   * explicit collection filter, collections left with no matching items are
   * omitted.
   */
  assembleExportPayload(
    userId: string,
    options: CookbookExportOptions = {},
  ): CookbookExportPayload {
    const owner = requireId(userId, 'userId');
    if (options === null || typeof options !== 'object') {
      throw new CookbookError('INVALID_INPUT', 'Export options must be an object.');
    }

    const buildFilter = (
      values: readonly string[] | undefined,
      label: string,
    ): Set<string> | null => {
      if (values === undefined) return null;
      if (!Array.isArray(values)) {
        throw new CookbookError('INVALID_INPUT', `${label} must be an array.`);
      }
      const set = new Set<string>();
      for (const value of values) {
        set.add(requireId(value, label));
      }
      return set;
    };

    const recipeFilter = buildFilter(options.recipeIds, 'options.recipeIds');
    const collectionFilter = buildFilter(
      options.collectionIds,
      'options.collectionIds',
    );

    const favorites = this.listFavorites(owner).filter(
      (record) => recipeFilter === null || recipeFilter.has(record.recipeId),
    );

    const collections: ExportedCollection[] = [];
    for (const collection of this.listCollections(owner)) {
      if (collectionFilter !== null && !collectionFilter.has(collection.id)) continue;
      const items = this.listCollectionItems(owner, collection.id).filter(
        (item) => recipeFilter === null || recipeFilter.has(item.recipeId),
      );
      if (recipeFilter !== null && collectionFilter === null && items.length === 0) {
        continue;
      }
      collections.push({ ...collection, items });
    }

    const notes = this.listNotes(owner).filter(
      (record) => recipeFilter === null || recipeFilter.has(record.recipeId),
    );
    const cookingHistory = this.listCookingHistory(owner).filter(
      (record) => recipeFilter === null || recipeFilter.has(record.recipeId),
    );
    const savedAiRecipes = this.listSavedAiRecipes(owner).filter((record) => {
      if (recipeFilter === null) return true;
      return record.recipeId !== null && recipeFilter.has(record.recipeId);
    });

    const collectionItems = collections.reduce(
      (total, collection) => total + collection.items.length,
      0,
    );

    return {
      schemaVersion: 1,
      exportedAt: this.nowIso(),
      userId: owner,
      favorites,
      collections,
      notes,
      cookingHistory,
      savedAiRecipes,
      totals: {
        favorites: favorites.length,
        collections: collections.length,
        collectionItems,
        notes: notes.length,
        cookingHistory: cookingHistory.length,
        savedAiRecipes: savedAiRecipes.length,
      },
    };
  }

  /** Convenience wrapper returning the export payload as pretty JSON text. */
  exportCookbookToJson(
    userId: string,
    options: CookbookExportOptions = {},
  ): string {
    return JSON.stringify(this.assembleExportPayload(userId, options), null, 2);
  }
}
