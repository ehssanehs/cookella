/**
 * SQLite repository for creator profiles and following (PRD sections 20-21).
 *
 * Owns every table and query behind:
 *  - public creator profiles (biography, profile image, permitted links) with a
 *    moderation visibility flag (`active` / `hidden`),
 *  - follow / unfollow relationships with idempotent follows and follower counts,
 *  - the creator's published recipe projection (status draft / published /
 *    archived) used for published-recipe counts,
 *  - per-recipe food and tutorial ratings (two independent dimensions) used to
 *    aggregate exact averages for a creator,
 *  - cooking results posted against a creator's published recipes, used for the
 *    "recent cooking results" section of a creator profile.
 *
 * The repository never opens its own connection: callers pass an open
 * `node:sqlite` `DatabaseSync` handle, and tables are created idempotently so
 * the repository works on a fresh database as well as on an existing Cookella
 * connection. As with the cookbook repository, foreign keys only point at
 * tables owned by this module so it stays usable in isolation before the user
 * and recipe aggregates exist.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const CREATOR_PROFILES_TABLE = 'creator_profiles';
export const CREATOR_FOLLOWS_TABLE = 'creator_follows';
export const CREATOR_RECIPES_TABLE = 'creator_published_recipes';
export const CREATOR_RECIPE_RATINGS_TABLE = 'creator_recipe_ratings';
export const CREATOR_COOKING_RESULTS_TABLE = 'creator_cooking_results';

/** Idempotent DDL for every creator table and its lookup indexes. */
export const CREATOR_DDL = `
CREATE TABLE IF NOT EXISTS ${CREATOR_PROFILES_TABLE} (
  user_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  bio TEXT,
  avatar_url TEXT,
  links_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'hidden')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_creator_profiles_status
  ON ${CREATOR_PROFILES_TABLE} (status, display_name);

CREATE TABLE IF NOT EXISTS ${CREATOR_FOLLOWS_TABLE} (
  follower_user_id TEXT NOT NULL,
  creator_user_id TEXT NOT NULL
    REFERENCES ${CREATOR_PROFILES_TABLE} (user_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (follower_user_id, creator_user_id),
  CHECK (follower_user_id <> creator_user_id)
);
CREATE INDEX IF NOT EXISTS idx_creator_follows_creator
  ON ${CREATOR_FOLLOWS_TABLE} (creator_user_id, created_at);

CREATE TABLE IF NOT EXISTS ${CREATOR_RECIPES_TABLE} (
  recipe_id TEXT PRIMARY KEY,
  creator_user_id TEXT NOT NULL
    REFERENCES ${CREATOR_PROFILES_TABLE} (user_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'published'
    CHECK (status IN ('draft', 'published', 'archived')),
  published_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_creator_recipes_creator
  ON ${CREATOR_RECIPES_TABLE} (creator_user_id, status);

CREATE TABLE IF NOT EXISTS ${CREATOR_RECIPE_RATINGS_TABLE} (
  recipe_id TEXT NOT NULL
    REFERENCES ${CREATOR_RECIPES_TABLE} (recipe_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  food_rating INTEGER
    CHECK (food_rating IS NULL OR (food_rating BETWEEN 1 AND 5)),
  tutorial_rating INTEGER
    CHECK (tutorial_rating IS NULL OR (tutorial_rating BETWEEN 1 AND 5)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (recipe_id, user_id)
);

CREATE TABLE IF NOT EXISTS ${CREATOR_COOKING_RESULTS_TABLE} (
  id TEXT PRIMARY KEY,
  creator_user_id TEXT NOT NULL
    REFERENCES ${CREATOR_PROFILES_TABLE} (user_id) ON DELETE CASCADE,
  recipe_id TEXT NOT NULL,
  cook_user_id TEXT NOT NULL,
  rating INTEGER
    CHECK (rating IS NULL OR (rating BETWEEN 1 AND 5)),
  note TEXT,
  photo_url TEXT,
  visibility TEXT NOT NULL DEFAULT 'visible'
    CHECK (visibility IN ('visible', 'hidden')),
  cooked_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_creator_cooking_results_recent
  ON ${CREATOR_COOKING_RESULTS_TABLE} (creator_user_id, visibility, cooked_at DESC);
`;

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type CreatorErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_RATING'
  | 'PROFILE_NOT_FOUND'
  | 'CREATOR_NOT_FOUND'
  | 'RECIPE_NOT_FOUND'
  | 'RESULT_NOT_FOUND'
  | 'CANNOT_FOLLOW_SELF';

/** Typed error raised for invalid creator input or missing records. */
export class CreatorError extends Error {
  readonly code: CreatorErrorCode;

  constructor(code: CreatorErrorCode, message: string) {
    super(message);
    this.name = 'CreatorError';
    this.code = code;
  }
}

/** Type guard for errors raised intentionally by this module. */
export function isCreatorError(value: unknown): value is CreatorError {
  return value instanceof CreatorError;
}

/* -------------------------------------------------------------------------- */
/* Public record types                                                        */
/* -------------------------------------------------------------------------- */

export type ProfileStatus = 'active' | 'hidden';
export type RecipePublicationStatus = 'draft' | 'published' | 'archived';
export type CookingResultVisibility = 'visible' | 'hidden';

export interface CreatorLink {
  label: string;
  url: string;
}

export interface CreatorProfile {
  userId: string;
  displayName: string;
  bio: string | null;
  avatarUrl: string | null;
  links: CreatorLink[];
  status: ProfileStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreatorProfileInput {
  displayName: string;
  bio?: string | null;
  avatarUrl?: string | null;
  links?: readonly CreatorLink[];
}

export interface FollowRecord {
  followerId: string;
  creatorId: string;
  createdAt: string;
}

export interface FollowingCreator {
  creatorId: string;
  displayName: string;
  avatarUrl: string | null;
  bio: string | null;
  followedAt: string;
  followerCount: number;
}

export interface CreatorRecipe {
  recipeId: string;
  creatorId: string;
  title: string;
  status: RecipePublicationStatus;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreatorRecipeInput {
  recipeId: string;
  title: string;
  status?: RecipePublicationStatus;
  /** Override for the publication timestamp (defaults to the injected clock). */
  publishedAt?: string | Date | null;
}

export interface CreatorRecipeRating {
  recipeId: string;
  userId: string;
  foodRating: number | null;
  tutorialRating: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface RateRecipeInput {
  /** Food quality rating 1-5. Omit on update to keep the current value. */
  foodRating?: number | null;
  /** Tutorial quality rating 1-5. Omit on update to keep the current value. */
  tutorialRating?: number | null;
}

export interface CookingResultInput {
  recipeId: string;
  cookUserId: string;
  rating?: number | null;
  note?: string | null;
  photoUrl?: string | null;
  cookedAt?: string | Date;
}

export interface CreatorCookingResult {
  id: string;
  creatorId: string;
  recipeId: string;
  recipeTitle: string | null;
  cookUserId: string;
  rating: number | null;
  note: string | null;
  photoUrl: string | null;
  visibility: CookingResultVisibility;
  cookedAt: string;
  createdAt: string;
}

export interface CreatorStatistics {
  creatorId: string;
  publishedRecipeCount: number;
  ratingCount: number;
  foodRatingCount: number;
  /** Exact arithmetic mean of food ratings on published recipes, or null. */
  foodRatingAverage: number | null;
  tutorialRatingCount: number;
  /** Exact arithmetic mean of tutorial ratings on published recipes, or null. */
  tutorialRatingAverage: number | null;
  followerCount: number;
  followingCount: number;
}

export interface PublicCreatorProfile extends CreatorProfile {
  statistics: CreatorStatistics;
  recentCookingResults: CreatorCookingResult[];
}

export interface PublicProfileOptions {
  /** Number of recent cooking results included (default 5, max 50). */
  recentResultsLimit?: number;
}

export interface ListFollowingOptions {
  limit?: number;
  offset?: number;
}

export interface ListPublicCreatorsOptions {
  limit?: number;
  offset?: number;
}

export interface RecentResultsOptions {
  limit?: number;
  offset?: number;
}

export interface CreatorRepositoryOptions {
  /** Clock used for every timestamp; injectable for deterministic tests. */
  now?: () => Date;
  /** Id generator for cooking results. */
  idFactory?: () => string;
}

/* -------------------------------------------------------------------------- */
/* Row shapes                                                                 */
/* -------------------------------------------------------------------------- */

interface ProfileRow {
  user_id: string;
  display_name: string;
  bio: string | null;
  avatar_url: string | null;
  links_json: string;
  status: string;
  created_at: string;
  updated_at: string;
}

interface FollowRow {
  follower_user_id: string;
  creator_user_id: string;
  created_at: string;
}

interface RecipeRow {
  recipe_id: string;
  creator_user_id: string;
  title: string;
  status: string;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RatingRow {
  recipe_id: string;
  user_id: string;
  food_rating: number | null;
  tutorial_rating: number | null;
  created_at: string;
  updated_at: string;
}

interface CookingResultRow {
  id: string;
  creator_user_id: string;
  recipe_id: string;
  cook_user_id: string;
  rating: number | null;
  note: string | null;
  photo_url: string | null;
  visibility: string;
  cooked_at: string;
  created_at: string;
  recipe_title: string | null;
}

interface AggregateRow {
  rating_count: number;
  food_count: number;
  food_sum: number;
  tutorial_count: number;
  tutorial_sum: number;
}

function parseLinks(json: string): CreatorLink[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const links: CreatorLink[] = [];
    for (const entry of parsed) {
      if (
        entry !== null &&
        typeof entry === 'object' &&
        typeof (entry as { label?: unknown }).label === 'string' &&
        typeof (entry as { url?: unknown }).url === 'string'
      ) {
        links.push({
          label: (entry as { label: string }).label,
          url: (entry as { url: string }).url,
        });
      }
    }
    return links;
  } catch {
    return [];
  }
}

function rowToProfile(row: ProfileRow): CreatorProfile {
  return {
    userId: row.user_id,
    displayName: row.display_name,
    bio: row.bio,
    avatarUrl: row.avatar_url,
    links: parseLinks(row.links_json),
    status: row.status as ProfileStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToFollow(row: FollowRow): FollowRecord {
  return {
    followerId: row.follower_user_id,
    creatorId: row.creator_user_id,
    createdAt: row.created_at,
  };
}

function rowToRecipe(row: RecipeRow): CreatorRecipe {
  return {
    recipeId: row.recipe_id,
    creatorId: row.creator_user_id,
    title: row.title,
    status: row.status as RecipePublicationStatus,
    publishedAt: row.published_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToRating(row: RatingRow): CreatorRecipeRating {
  return {
    recipeId: row.recipe_id,
    userId: row.user_id,
    foodRating: row.food_rating === null ? null : Number(row.food_rating),
    tutorialRating:
      row.tutorial_rating === null ? null : Number(row.tutorial_rating),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToCookingResult(row: CookingResultRow): CreatorCookingResult {
  return {
    id: row.id,
    creatorId: row.creator_user_id,
    recipeId: row.recipe_id,
    recipeTitle: row.recipe_title ?? null,
    cookUserId: row.cook_user_id,
    rating: row.rating === null ? null : Number(row.rating),
    note: row.note,
    photoUrl: row.photo_url,
    visibility: row.visibility as CookingResultVisibility,
    cookedAt: row.cooked_at,
    createdAt: row.created_at,
  };
}

/* -------------------------------------------------------------------------- */
/* Input normalisation                                                        */
/* -------------------------------------------------------------------------- */

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CreatorError('INVALID_INPUT', `${label} must be a non-empty string.`);
  }
  return value;
}

function normalizeText(
  value: unknown,
  label: string,
  maxLength: number,
): string {
  if (typeof value !== 'string') {
    throw new CreatorError('INVALID_INPUT', `${label} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new CreatorError('INVALID_INPUT', `${label} must be a non-empty string.`);
  }
  if (trimmed.length > maxLength) {
    throw new CreatorError(
      'INVALID_INPUT',
      `${label} must be at most ${maxLength} characters.`,
    );
  }
  return trimmed;
}

function normalizeOptionalText(
  value: unknown,
  label: string,
  maxLength: number,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new CreatorError('INVALID_INPUT', `${label} must be a string when provided.`);
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > maxLength) {
    throw new CreatorError(
      'INVALID_INPUT',
      `${label} must be at most ${maxLength} characters.`,
    );
  }
  return trimmed;
}

function normalizeHttpUrl(value: unknown, label: string): string {
  const text = normalizeText(value, label, 500);
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new CreatorError('INVALID_INPUT', `${label} must be a valid URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CreatorError(
      'INVALID_INPUT',
      `${label} must use http or https.`,
    );
  }
  return text;
}

function normalizeOptionalHttpUrl(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return normalizeHttpUrl(value, label);
}

function normalizeLinks(value: unknown): CreatorLink[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new CreatorError('INVALID_INPUT', 'links must be an array.');
  }
  if (value.length > 5) {
    throw new CreatorError('INVALID_INPUT', 'links must contain at most 5 entries.');
  }
  const links: CreatorLink[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') {
      throw new CreatorError(
        'INVALID_INPUT',
        'Each link must be an object with label and url.',
      );
    }
    const label = normalizeText(
      (entry as { label?: unknown }).label,
      'links.label',
      60,
    );
    const url = normalizeHttpUrl((entry as { url?: unknown }).url, 'links.url');
    links.push({ label, url });
  }
  return links;
}

function normalizeProfileStatus(value: unknown): ProfileStatus {
  if (value === 'active' || value === 'hidden') return value;
  throw new CreatorError(
    'INVALID_INPUT',
    "status must be either 'active' or 'hidden'.",
  );
}

function normalizeRecipeStatus(value: unknown): RecipePublicationStatus {
  if (value === undefined || value === null) return 'published';
  if (value === 'draft' || value === 'published' || value === 'archived') {
    return value;
  }
  throw new CreatorError(
    'INVALID_INPUT',
    "status must be 'draft', 'published' or 'archived'.",
  );
}

function normalizeRatingDimension(
  value: unknown,
  label: string,
): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 5
  ) {
    throw new CreatorError(
      'INVALID_RATING',
      `${label} must be an integer between 1 and 5.`,
    );
  }
  return value;
}

function normalizeOptionalRating(value: unknown, label: string): number | null {
  if (value === undefined || value === null) return null;
  return normalizeRatingDimension(value, label);
}

function normalizeDate(value: unknown, label: string): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new CreatorError('INVALID_INPUT', `${label} is not a valid date.`);
    }
    return value.toISOString();
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  throw new CreatorError('INVALID_INPUT', `${label} is not a valid date.`);
}

function normalizeLimit(value: unknown, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > max
  ) {
    throw new CreatorError(
      'INVALID_INPUT',
      `limit must be an integer between 0 and ${max}.`,
    );
  }
  return value;
}

function normalizeOffset(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new CreatorError(
      'INVALID_INPUT',
      'offset must be a non-negative integer.',
    );
  }
  return value;
}

function normalizePhotoUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new CreatorError('INVALID_INPUT', 'photoUrl must be a string when provided.');
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > 500) {
    throw new CreatorError('INVALID_INPUT', 'photoUrl must be at most 500 characters.');
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      throw new CreatorError('INVALID_INPUT', 'photoUrl must not be protocol-relative.');
    }
    return trimmed;
  }
  return normalizeHttpUrl(trimmed, 'photoUrl');
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Repository over an open `DatabaseSync` handle. Constructing it ensures the
 * creator tables exist; it never opens its own connection.
 */
export class CreatorRepository {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private readonly idFactory: () => string;

  constructor(db: DatabaseSync, options: CreatorRepositoryOptions = {}) {
    this.db = db;
    this.clock = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.db.exec(CREATOR_DDL);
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
  /* Profiles                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * Creates a creator profile or replaces the editable fields of an existing
   * one. The moderation status is never changed by this method; a profile
   * stays hidden until a moderator restores it.
   */
  upsertProfile(userId: string, input: CreatorProfileInput): CreatorProfile {
    const owner = requireId(userId, 'userId');
    if (input === null || typeof input !== 'object') {
      throw new CreatorError('INVALID_INPUT', 'Profile input must be an object.');
    }
    const displayName = normalizeText(input.displayName, 'displayName', 120);
    const bio = normalizeOptionalText(input.bio, 'bio', 2000);
    const avatarUrl = normalizeOptionalHttpUrl(input.avatarUrl, 'avatarUrl');
    const links = normalizeLinks(input.links);
    const linksJson = JSON.stringify(links);
    const ts = this.nowIso();
    const existing = this.getProfileRow(owner);
    if (existing === undefined) {
      this.db
        .prepare(
          `INSERT INTO ${CREATOR_PROFILES_TABLE}
             (user_id, display_name, bio, avatar_url, links_json, status,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(owner, displayName, bio, avatarUrl, linksJson, ts, ts);
    } else {
      this.db
        .prepare(
          `UPDATE ${CREATOR_PROFILES_TABLE}
              SET display_name = ?, bio = ?, avatar_url = ?, links_json = ?,
                  updated_at = ?
            WHERE user_id = ?`,
        )
        .run(displayName, bio, avatarUrl, linksJson, ts, owner);
    }
    return this.requireProfile(owner);
  }

  private getProfileRow(userId: string): ProfileRow | undefined {
    return this.db
      .prepare(`SELECT * FROM ${CREATOR_PROFILES_TABLE} WHERE user_id = ?`)
      .get(userId) as ProfileRow | undefined;
  }

  private requireProfile(userId: string): CreatorProfile {
    const row = this.getProfileRow(userId);
    if (row === undefined) {
      throw new CreatorError('PROFILE_NOT_FOUND', 'Creator profile was not found.');
    }
    return rowToProfile(row);
  }

  /** Returns the profile regardless of moderation status, or `null`. */
  getProfile(userId: string): CreatorProfile | null {
    const owner = requireId(userId, 'userId');
    const row = this.getProfileRow(owner);
    return row === undefined ? null : rowToProfile(row);
  }

  /**
   * Moderator action: hides a profile from every public read. Returns the
   * updated profile. Idempotent when already hidden.
   */
  setProfileStatus(userId: string, status: ProfileStatus): CreatorProfile {
    const owner = requireId(userId, 'userId');
    const next = normalizeProfileStatus(status);
    const existing = this.getProfileRow(owner);
    if (existing === undefined) {
      throw new CreatorError('PROFILE_NOT_FOUND', 'Creator profile was not found.');
    }
    if (existing.status !== next) {
      this.db
        .prepare(
          `UPDATE ${CREATOR_PROFILES_TABLE}
              SET status = ?, updated_at = ?
            WHERE user_id = ?`,
        )
        .run(next, this.nowIso(), owner);
    }
    return this.requireProfile(owner);
  }

  hideProfile(userId: string): CreatorProfile {
    return this.setProfileStatus(userId, 'hidden');
  }

  restoreProfile(userId: string): CreatorProfile {
    return this.setProfileStatus(userId, 'active');
  }

  /**
   * Public creator page payload: profile, aggregate statistics and recent
   * cooking results. Returns `null` for unknown or hidden profiles.
   */
  getPublicProfile(
    creatorId: string,
    options: PublicProfileOptions = {},
  ): PublicCreatorProfile | null {
    const owner = requireId(creatorId, 'creatorId');
    if (options === null || typeof options !== 'object') {
      throw new CreatorError('INVALID_INPUT', 'Profile options must be an object.');
    }
    const limit = normalizeLimit(options.recentResultsLimit, 5, 50);
    const row = this.getProfileRow(owner);
    if (row === undefined || row.status !== 'active') return null;
    const profile = rowToProfile(row);
    return {
      ...profile,
      statistics: this.getStatistics(owner),
      recentCookingResults: this.listRecentCookingResults(owner, { limit }),
    };
  }

  /**
   * Lists active (non-hidden) creator profiles ordered by follower count
   * descending, then display name and user id for a stable order.
   */
  listPublicCreators(
    options: ListPublicCreatorsOptions = {},
  ): PublicCreatorProfile[] {
    if (options === null || typeof options !== 'object') {
      throw new CreatorError('INVALID_INPUT', 'List options must be an object.');
    }
    const limit = normalizeLimit(options.limit, 20, 100);
    const offset = normalizeOffset(options.offset);
    const rows = this.db
      .prepare(
        `SELECT p.* FROM ${CREATOR_PROFILES_TABLE} p
           LEFT JOIN (
             SELECT creator_user_id, COUNT(*) AS follower_count
               FROM ${CREATOR_FOLLOWS_TABLE}
              GROUP BY creator_user_id
           ) f ON f.creator_user_id = p.user_id
          WHERE p.status = 'active'
          ORDER BY COALESCE(f.follower_count, 0) DESC,
                   p.display_name COLLATE NOCASE ASC,
                   p.user_id ASC
          LIMIT ? OFFSET ?`,
      )
      .all(limit, offset) as unknown as ProfileRow[];
    return rows.map((row) => {
      const profile = rowToProfile(row);
      return {
        ...profile,
        statistics: this.getStatistics(profile.userId),
        recentCookingResults: this.listRecentCookingResults(profile.userId, {
          limit: 5,
        }),
      };
    });
  }

  /**
   * Deletes a profile and every row that belongs to it: follows in both
   * directions, recipes with their ratings, and cooking results. Returns
   * `true` when a profile was removed.
   */
  deleteProfile(userId: string): boolean {
    const owner = requireId(userId, 'userId');
    return this.transaction(() => {
      const existing = this.getProfileRow(owner);
      if (existing === undefined) return false;
      this.db
        .prepare(
          `DELETE FROM ${CREATOR_FOLLOWS_TABLE}
            WHERE follower_user_id = ? OR creator_user_id = ?`,
        )
        .run(owner, owner);
      this.db
        .prepare(
          `DELETE FROM ${CREATOR_RECIPE_RATINGS_TABLE}
            WHERE recipe_id IN (
              SELECT recipe_id FROM ${CREATOR_RECIPES_TABLE}
               WHERE creator_user_id = ?
            )`,
        )
        .run(owner);
      this.db
        .prepare(`DELETE FROM ${CREATOR_RECIPES_TABLE} WHERE creator_user_id = ?`)
        .run(owner);
      this.db
        .prepare(
          `DELETE FROM ${CREATOR_COOKING_RESULTS_TABLE}
            WHERE creator_user_id = ? OR cook_user_id = ?`,
        )
        .run(owner, owner);
      const result = this.db
        .prepare(`DELETE FROM ${CREATOR_PROFILES_TABLE} WHERE user_id = ?`)
        .run(owner);
      return Number(result.changes) > 0;
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Following                                                              */
  /* ---------------------------------------------------------------------- */

  /**
   * Follows a creator. Repeating the follow is idempotent: the original
   * follow record (and timestamp) is returned and no duplicate row is stored.
   * Unknown or hidden creators are indistinguishable to callers.
   */
  follow(followerId: string, creatorId: string): FollowRecord {
    const follower = requireId(followerId, 'followerId');
    const creator = requireId(creatorId, 'creatorId');
    if (follower === creator) {
      throw new CreatorError('CANNOT_FOLLOW_SELF', 'A user cannot follow themselves.');
    }
    const profile = this.getProfileRow(creator);
    if (profile === undefined || profile.status !== 'active') {
      throw new CreatorError('CREATOR_NOT_FOUND', 'Creator was not found.');
    }
    const existing = this.getFollowRow(follower, creator);
    if (existing !== undefined) return rowToFollow(existing);
    const ts = this.nowIso();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO ${CREATOR_FOLLOWS_TABLE}
           (follower_user_id, creator_user_id, created_at)
         VALUES (?, ?, ?)`,
      )
      .run(follower, creator, ts);
    const stored = this.getFollowRow(follower, creator);
    if (stored === undefined) {
      throw new CreatorError('INVALID_INPUT', 'Follow could not be stored.');
    }
    return rowToFollow(stored);
  }

  private getFollowRow(
    followerId: string,
    creatorId: string,
  ): FollowRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM ${CREATOR_FOLLOWS_TABLE}
          WHERE follower_user_id = ? AND creator_user_id = ?`,
      )
      .get(followerId, creatorId) as FollowRow | undefined;
  }

  /** Removes a follow. Returns `true` when a row was deleted. */
  unfollow(followerId: string, creatorId: string): boolean {
    const follower = requireId(followerId, 'followerId');
    const creator = requireId(creatorId, 'creatorId');
    const result = this.db
      .prepare(
        `DELETE FROM ${CREATOR_FOLLOWS_TABLE}
          WHERE follower_user_id = ? AND creator_user_id = ?`,
      )
      .run(follower, creator);
    return Number(result.changes) > 0;
  }

  isFollowing(followerId: string, creatorId: string): boolean {
    const follower = requireId(followerId, 'followerId');
    const creator = requireId(creatorId, 'creatorId');
    if (follower === creator) return false;
    return this.getFollowRow(follower, creator) !== undefined;
  }

  /** Number of users following the creator, including followers of hidden ones. */
  getFollowerCount(creatorId: string): number {
    const creator = requireId(creatorId, 'creatorId');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM ${CREATOR_FOLLOWS_TABLE}
          WHERE creator_user_id = ?`,
      )
      .get(creator) as { count: number } | undefined;
    return row === undefined ? 0 : Number(row.count);
  }

  /**
   * Lists the creators a user follows, newest follow first. Only active
   * profiles are returned, so a moderated profile never leaks through a
   * following list.
   */
  listFollowing(
    followerId: string,
    options: ListFollowingOptions = {},
  ): FollowingCreator[] {
    const follower = requireId(followerId, 'followerId');
    if (options === null || typeof options !== 'object') {
      throw new CreatorError('INVALID_INPUT', 'List options must be an object.');
    }
    const limit = normalizeLimit(options.limit, 100, 500);
    const offset = normalizeOffset(options.offset);
    const rows = this.db
      .prepare(
        `SELECT f.creator_user_id, f.created_at AS followed_at,
                p.display_name, p.avatar_url, p.bio
           FROM ${CREATOR_FOLLOWS_TABLE} f
           JOIN ${CREATOR_PROFILES_TABLE} p ON p.user_id = f.creator_user_id
          WHERE f.follower_user_id = ? AND p.status = 'active'
          ORDER BY f.created_at DESC, f.rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(follower, limit, offset) as unknown as Array<{
      creator_user_id: string;
      followed_at: string;
      display_name: string;
      avatar_url: string | null;
      bio: string | null;
    }>;
    return rows.map((row) => ({
      creatorId: row.creator_user_id,
      displayName: row.display_name,
      avatarUrl: row.avatar_url,
      bio: row.bio,
      followedAt: row.followed_at,
      followerCount: this.getFollowerCount(row.creator_user_id),
    }));
  }

  /**
   * Lists followers of an active creator, newest follow first. Hidden or
   * unknown creators return an empty list publicly.
   */
  listFollowers(creatorId: string): FollowRecord[] {
    const creator = requireId(creatorId, 'creatorId');
    const profile = this.getProfileRow(creator);
    if (profile === undefined || profile.status !== 'active') return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM ${CREATOR_FOLLOWS_TABLE}
          WHERE creator_user_id = ?
          ORDER BY created_at DESC, rowid DESC`,
      )
      .all(creator) as unknown as FollowRow[];
    return rows.map(rowToFollow);
  }

  /* ---------------------------------------------------------------------- */
  /* Published recipes                                                      */
  /* ---------------------------------------------------------------------- */

  /**
   * Records a recipe for a creator, or updates an already recorded recipe
   * owned by that creator. Records owned by another creator are refused so a
   * creator cannot claim someone else's recipe.
   */
  upsertRecipe(creatorId: string, input: CreatorRecipeInput): CreatorRecipe {
    const owner = requireId(creatorId, 'creatorId');
    if (input === null || typeof input !== 'object') {
      throw new CreatorError('INVALID_INPUT', 'Recipe input must be an object.');
    }
    const recipeId = requireId(input.recipeId, 'recipeId');
    const title = normalizeText(input.title, 'title', 200);
    const status = normalizeRecipeStatus(input.status);
    const existingRow = this.db
      .prepare(`SELECT * FROM ${CREATOR_RECIPES_TABLE} WHERE recipe_id = ?`)
      .get(recipeId) as RecipeRow | undefined;
    if (existingRow !== undefined && existingRow.creator_user_id !== owner) {
      throw new CreatorError(
        'RECIPE_NOT_FOUND',
        'Recipe was not found for this creator.',
      );
    }
    this.requireProfile(owner);
    const ts = this.nowIso();
    if (existingRow === undefined) {
      let publishedAt: string | null = null;
      if (input.publishedAt !== undefined && input.publishedAt !== null) {
        publishedAt = normalizeDate(input.publishedAt, 'publishedAt');
      } else if (status === 'published') {
        publishedAt = ts;
      }
      this.db
        .prepare(
          `INSERT INTO ${CREATOR_RECIPES_TABLE}
             (recipe_id, creator_user_id, title, status, published_at,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(recipeId, owner, title, status, publishedAt, ts, ts);
    } else {
      let publishedAt = existingRow.published_at;
      if (input.publishedAt !== undefined) {
        publishedAt =
          input.publishedAt === null
            ? null
            : normalizeDate(input.publishedAt, 'publishedAt');
        if (publishedAt === null && status === 'published') publishedAt = ts;
      } else if (status === 'published' && publishedAt === null) {
        publishedAt = ts;
      }
      this.db
        .prepare(
          `UPDATE ${CREATOR_RECIPES_TABLE}
              SET title = ?, status = ?, published_at = ?, updated_at = ?
            WHERE recipe_id = ? AND creator_user_id = ?`,
        )
        .run(title, status, publishedAt, ts, recipeId, owner);
    }
    return this.getRecipe(recipeId) as CreatorRecipe;
  }

  getRecipe(recipeId: string): CreatorRecipe | null {
    const id = requireId(recipeId, 'recipeId');
    const row = this.db
      .prepare(`SELECT * FROM ${CREATOR_RECIPES_TABLE} WHERE recipe_id = ?`)
      .get(id) as RecipeRow | undefined;
    return row === undefined ? null : rowToRecipe(row);
  }

  /** Changes a recipe's publication status within its owning creator. */
  setRecipeStatus(
    creatorId: string,
    recipeId: string,
    status: RecipePublicationStatus,
  ): CreatorRecipe {
    const owner = requireId(creatorId, 'creatorId');
    const id = requireId(recipeId, 'recipeId');
    const next = normalizeRecipeStatus(status);
    const existing = this.db
      .prepare(
        `SELECT * FROM ${CREATOR_RECIPES_TABLE}
          WHERE recipe_id = ? AND creator_user_id = ?`,
      )
      .get(id, owner) as RecipeRow | undefined;
    if (existing === undefined) {
      throw new CreatorError(
        'RECIPE_NOT_FOUND',
        'Recipe was not found for this creator.',
      );
    }
    const ts = this.nowIso();
    let publishedAt = existing.published_at;
    if (next === 'published' && publishedAt === null) publishedAt = ts;
    this.db
      .prepare(
        `UPDATE ${CREATOR_RECIPES_TABLE}
            SET status = ?, published_at = ?, updated_at = ?
          WHERE recipe_id = ? AND creator_user_id = ?`,
      )
      .run(next, publishedAt, ts, id, owner);
    return this.getRecipe(id) as CreatorRecipe;
  }

  /** Removes a recipe record and its ratings. Returns `true` if removed. */
  removeRecipe(creatorId: string, recipeId: string): boolean {
    const owner = requireId(creatorId, 'creatorId');
    const id = requireId(recipeId, 'recipeId');
    return this.transaction(() => {
      const existing = this.db
        .prepare(
          `SELECT 1 AS present FROM ${CREATOR_RECIPES_TABLE}
            WHERE recipe_id = ? AND creator_user_id = ?`,
        )
        .get(id, owner) as { present: number } | undefined;
      if (existing === undefined) return false;
      this.db
        .prepare(`DELETE FROM ${CREATOR_RECIPE_RATINGS_TABLE} WHERE recipe_id = ?`)
        .run(id);
      this.db
        .prepare(`DELETE FROM ${CREATOR_RECIPES_TABLE} WHERE recipe_id = ?`)
        .run(id);
      return true;
    });
  }

  listCreatorRecipes(
    creatorId: string,
    options: { status?: RecipePublicationStatus } = {},
  ): CreatorRecipe[] {
    const owner = requireId(creatorId, 'creatorId');
    if (options === null || typeof options !== 'object') {
      throw new CreatorError('INVALID_INPUT', 'List options must be an object.');
    }
    const params: string[] = [owner];
    let statusClause = '';
    if (options.status !== undefined) {
      statusClause = ' AND status = ?';
      params.push(normalizeRecipeStatus(options.status));
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM ${CREATOR_RECIPES_TABLE}
          WHERE creator_user_id = ?${statusClause}
          ORDER BY COALESCE(published_at, created_at) DESC, rowid DESC`,
      )
      .all(...params) as unknown as RecipeRow[];
    return rows.map(rowToRecipe);
  }

  /* ---------------------------------------------------------------------- */
  /* Ratings (food and tutorial, two independent dimensions)                */
  /* ---------------------------------------------------------------------- */

  /**
   * Creates or updates a user's rating for a recorded recipe. Each dimension
   * is independent: omitting one on update keeps its previous value. On
   * create at least one dimension must be supplied.
   */
  rateRecipe(
    recipeId: string,
    userId: string,
    input: RateRecipeInput,
  ): CreatorRecipeRating {
    const recipe = requireId(recipeId, 'recipeId');
    const rater = requireId(userId, 'userId');
    if (input === null || typeof input !== 'object') {
      throw new CreatorError('INVALID_INPUT', 'Rating input must be an object.');
    }
    const recipeRow = this.db
      .prepare(`SELECT 1 AS present FROM ${CREATOR_RECIPES_TABLE} WHERE recipe_id = ?`)
      .get(recipe) as { present: number } | undefined;
    if (recipeRow === undefined) {
      throw new CreatorError('RECIPE_NOT_FOUND', 'Recipe was not found.');
    }
    const existing = this.getRecipeRating(recipe, rater);
    const foodRating =
      input.foodRating === undefined
        ? existing?.foodRating ?? null
        : normalizeRatingDimension(input.foodRating, 'foodRating');
    const tutorialRating =
      input.tutorialRating === undefined
        ? existing?.tutorialRating ?? null
        : normalizeRatingDimension(input.tutorialRating, 'tutorialRating');
    if (foodRating === null && tutorialRating === null) {
      throw new CreatorError(
        'INVALID_INPUT',
        'At least one of foodRating or tutorialRating is required.',
      );
    }
    const ts = this.nowIso();
    if (existing === null) {
      this.db
        .prepare(
          `INSERT INTO ${CREATOR_RECIPE_RATINGS_TABLE}
             (recipe_id, user_id, food_rating, tutorial_rating,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(recipe, rater, foodRating, tutorialRating, ts, ts);
    } else {
      this.db
        .prepare(
          `UPDATE ${CREATOR_RECIPE_RATINGS_TABLE}
              SET food_rating = ?, tutorial_rating = ?, updated_at = ?
            WHERE recipe_id = ? AND user_id = ?`,
        )
        .run(foodRating, tutorialRating, ts, recipe, rater);
    }
    return this.getRecipeRating(recipe, rater) as CreatorRecipeRating;
  }

  getRecipeRating(recipeId: string, userId: string): CreatorRecipeRating | null {
    const recipe = requireId(recipeId, 'recipeId');
    const rater = requireId(userId, 'userId');
    const row = this.db
      .prepare(
        `SELECT * FROM ${CREATOR_RECIPE_RATINGS_TABLE}
          WHERE recipe_id = ? AND user_id = ?`,
      )
      .get(recipe, rater) as RatingRow | undefined;
    return row === undefined ? null : rowToRating(row);
  }

  listRecipeRatings(recipeId: string): CreatorRecipeRating[] {
    const recipe = requireId(recipeId, 'recipeId');
    const rows = this.db
      .prepare(
        `SELECT * FROM ${CREATOR_RECIPE_RATINGS_TABLE}
          WHERE recipe_id = ?
          ORDER BY created_at DESC, rowid DESC`,
      )
      .all(recipe) as unknown as RatingRow[];
    return rows.map(rowToRating);
  }

  removeRecipeRating(recipeId: string, userId: string): boolean {
    const recipe = requireId(recipeId, 'recipeId');
    const rater = requireId(userId, 'userId');
    const result = this.db
      .prepare(
        `DELETE FROM ${CREATOR_RECIPE_RATINGS_TABLE}
          WHERE recipe_id = ? AND user_id = ?`,
      )
      .run(recipe, rater);
    return Number(result.changes) > 0;
  }

  /* ---------------------------------------------------------------------- */
  /* Cooking results                                                        */
  /* ---------------------------------------------------------------------- */

  /**
   * Records a community cooking result for a creator's published recipe.
   * Only published recipes owned by the creator accept results.
   */
  addCookingResult(
    creatorId: string,
    input: CookingResultInput,
  ): CreatorCookingResult {
    const owner = requireId(creatorId, 'creatorId');
    if (input === null || typeof input !== 'object') {
      throw new CreatorError('INVALID_INPUT', 'Cooking result input must be an object.');
    }
    const recipeId = requireId(input.recipeId, 'recipeId');
    const cookUserId = requireId(input.cookUserId, 'cookUserId');
    const rating = normalizeOptionalRating(input.rating, 'rating');
    const note = normalizeOptionalText(input.note, 'note', 2000);
    const photoUrl = normalizePhotoUrl(input.photoUrl);
    const recipeRow = this.db
      .prepare(
        `SELECT * FROM ${CREATOR_RECIPES_TABLE}
          WHERE recipe_id = ? AND creator_user_id = ? AND status = 'published'`,
      )
      .get(recipeId, owner) as RecipeRow | undefined;
    if (recipeRow === undefined) {
      throw new CreatorError(
        'RECIPE_NOT_FOUND',
        'Published recipe was not found for this creator.',
      );
    }
    const createdAt = this.nowIso();
    const cookedAt =
      input.cookedAt === undefined
        ? createdAt
        : normalizeDate(input.cookedAt, 'cookedAt');
    const id = this.idFactory();
    this.db
      .prepare(
        `INSERT INTO ${CREATOR_COOKING_RESULTS_TABLE}
           (id, creator_user_id, recipe_id, cook_user_id, rating, note,
            photo_url, visibility, cooked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'visible', ?, ?)`,
      )
      .run(id, owner, recipeId, cookUserId, rating, note, photoUrl, cookedAt, createdAt);
    return this.getCookingResult(id) as CreatorCookingResult;
  }

  getCookingResult(id: string): CreatorCookingResult | null {
    const resultId = requireId(id, 'resultId');
    const row = this.db
      .prepare(
        `SELECT r.*, p.title AS recipe_title
           FROM ${CREATOR_COOKING_RESULTS_TABLE} r
           LEFT JOIN ${CREATOR_RECIPES_TABLE} p ON p.recipe_id = r.recipe_id
          WHERE r.id = ?`,
      )
      .get(resultId) as CookingResultRow | undefined;
    return row === undefined ? null : rowToCookingResult(row);
  }

  /** Moderator action: hides a cooking result from public profile listings. */
  setCookingResultVisibility(
    id: string,
    visibility: CookingResultVisibility,
  ): CreatorCookingResult {
    const resultId = requireId(id, 'resultId');
    if (visibility !== 'visible' && visibility !== 'hidden') {
      throw new CreatorError(
        'INVALID_INPUT',
        "visibility must be either 'visible' or 'hidden'.",
      );
    }
    const existing = this.db
      .prepare(
        `SELECT 1 AS present FROM ${CREATOR_COOKING_RESULTS_TABLE} WHERE id = ?`,
      )
      .get(resultId) as { present: number } | undefined;
    if (existing === undefined) {
      throw new CreatorError('RESULT_NOT_FOUND', 'Cooking result was not found.');
    }
    this.db
      .prepare(
        `UPDATE ${CREATOR_COOKING_RESULTS_TABLE}
            SET visibility = ?
          WHERE id = ?`,
      )
      .run(visibility, resultId);
    return this.getCookingResult(resultId) as CreatorCookingResult;
  }

  deleteCookingResult(id: string): boolean {
    const resultId = requireId(id, 'resultId');
    const result = this.db
      .prepare(`DELETE FROM ${CREATOR_COOKING_RESULTS_TABLE} WHERE id = ?`)
      .run(resultId);
    return Number(result.changes) > 0;
  }

  /**
   * Lists visible cooking results for a creator's still-published recipes,
   * newest cooked first. Hidden or unknown creators return an empty list.
   */
  listRecentCookingResults(
    creatorId: string,
    options: RecentResultsOptions = {},
  ): CreatorCookingResult[] {
    const owner = requireId(creatorId, 'creatorId');
    if (options === null || typeof options !== 'object') {
      throw new CreatorError('INVALID_INPUT', 'List options must be an object.');
    }
    const limit = normalizeLimit(options.limit, 5, 50);
    const offset = normalizeOffset(options.offset);
    const profile = this.getProfileRow(owner);
    if (profile === undefined || profile.status !== 'active') return [];
    const rows = this.db
      .prepare(
        `SELECT r.*, p.title AS recipe_title
           FROM ${CREATOR_COOKING_RESULTS_TABLE} r
           JOIN ${CREATOR_RECIPES_TABLE} p ON p.recipe_id = r.recipe_id
          WHERE r.creator_user_id = ?
            AND r.visibility = 'visible'
            AND p.creator_user_id = r.creator_user_id
            AND p.status = 'published'
          ORDER BY r.cooked_at DESC, r.created_at DESC, r.rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(owner, limit, offset) as unknown as CookingResultRow[];
    return rows.map(rowToCookingResult);
  }

  /* ---------------------------------------------------------------------- */
  /* Statistics                                                             */
  /* ---------------------------------------------------------------------- */

  /**
   * Aggregates a creator's public numbers. Only recipes with status
   * `published` contribute to the recipe count and to the rating averages;
   * drafts, archived recipes and ratings on them are excluded. Averages are
   * exact sums divided by their counts and are `null` when there are no
   * ratings in that dimension.
   */
  getStatistics(creatorId: string): CreatorStatistics {
    const owner = requireId(creatorId, 'creatorId');
    this.requireProfile(owner);

    const recipeRow = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM ${CREATOR_RECIPES_TABLE}
          WHERE creator_user_id = ? AND status = 'published'`,
      )
      .get(owner) as { count: number } | undefined;

    const aggregate = this.db
      .prepare(
        `SELECT
           COUNT(*) AS rating_count,
           COALESCE(SUM(CASE WHEN r.food_rating IS NOT NULL THEN 1 ELSE 0 END), 0) AS food_count,
           COALESCE(SUM(CASE WHEN r.food_rating IS NOT NULL THEN r.food_rating ELSE 0 END), 0) AS food_sum,
           COALESCE(SUM(CASE WHEN r.tutorial_rating IS NOT NULL THEN 1 ELSE 0 END), 0) AS tutorial_count,
           COALESCE(SUM(CASE WHEN r.tutorial_rating IS NOT NULL THEN r.tutorial_rating ELSE 0 END), 0) AS tutorial_sum
          FROM ${CREATOR_RECIPE_RATINGS_TABLE} r
          JOIN ${CREATOR_RECIPES_TABLE} p ON p.recipe_id = r.recipe_id
         WHERE p.creator_user_id = ? AND p.status = 'published'`,
      )
      .get(owner) as AggregateRow | undefined;

    const followerRow = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM ${CREATOR_FOLLOWS_TABLE}
          WHERE creator_user_id = ?`,
      )
      .get(owner) as { count: number } | undefined;
    const followingRow = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM ${CREATOR_FOLLOWS_TABLE}
          WHERE follower_user_id = ?`,
      )
      .get(owner) as { count: number } | undefined;

    const ratingCount = aggregate === undefined ? 0 : Number(aggregate.rating_count);
    const foodCount = aggregate === undefined ? 0 : Number(aggregate.food_count);
    const foodSum = aggregate === undefined ? 0 : Number(aggregate.food_sum);
    const tutorialCount =
      aggregate === undefined ? 0 : Number(aggregate.tutorial_count);
    const tutorialSum = aggregate === undefined ? 0 : Number(aggregate.tutorial_sum);

    return {
      creatorId: owner,
      publishedRecipeCount:
        recipeRow === undefined ? 0 : Number(recipeRow.count),
      ratingCount,
      foodRatingCount: foodCount,
      foodRatingAverage: foodCount === 0 ? null : foodSum / foodCount,
      tutorialRatingCount: tutorialCount,
      tutorialRatingAverage:
        tutorialCount === 0 ? null : tutorialSum / tutorialCount,
      followerCount: followerRow === undefined ? 0 : Number(followerRow.count),
      followingCount: followingRow === undefined ? 0 : Number(followingRow.count),
    };
  }
}
