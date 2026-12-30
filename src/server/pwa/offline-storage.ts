/**
 * Local-storage persistence for offline use (PRD section 26.3).
 *
 * Two things survive a reload or an offline launch through this adapter:
 *  - saved recipes (the full recipe snapshot, localized metadata and URL),
 *  - in-progress cooking sessions (current step, completed steps, checked
 *    ingredients, timers and servings).
 *
 * The adapter depends on a minimal synchronous `StorageLike` interface that
 * is structurally identical to `window.localStorage` in browsers, so tests
 * run against an in-memory implementation and browser code can pass
 * `window.localStorage` directly. Every record is JSON with a schema version;
 * reads never throw on corrupt or tampered data (they return `null`), while
 * writes raise typed `OfflineStorageError` errors.
 */
import { isLocaleCode, resolveLocaleCode } from '../i18n/locale.ts';
import type { LocaleCode } from '../i18n/locale.ts';

export const OFFLINE_STORAGE_SCHEMA_VERSION = 1 as const;
export const OFFLINE_STORAGE_PREFIX = 'cookella.offline.v1' as const;

/** Storage keys used by the adapter. Kept in one place for browser helpers. */
export const OFFLINE_STORAGE_KEYS = Object.freeze({
  savedRecipeIndex: `${OFFLINE_STORAGE_PREFIX}.saved-recipe-index`,
  savedRecipePrefix: `${OFFLINE_STORAGE_PREFIX}.saved-recipe.`,
  cookingSessionIndex: `${OFFLINE_STORAGE_PREFIX}.cooking-session-index`,
  cookingSessionPrefix: `${OFFLINE_STORAGE_PREFIX}.cooking-session.`,
});

/** Minimal synchronous storage surface shared by `localStorage` and mocks. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type OfflineStorageErrorCode =
  | 'INVALID_INPUT'
  | 'STORAGE_UNAVAILABLE'
  | 'STORAGE_WRITE_FAILED'
  | 'NOT_FOUND';

/** Typed error raised by the offline storage adapter. */
export class OfflineStorageError extends Error {
  readonly code: OfflineStorageErrorCode;

  constructor(code: OfflineStorageErrorCode, message: string) {
    super(message);
    this.name = 'OfflineStorageError';
    this.code = code;
  }
}

/** Type guard for errors raised intentionally by this module. */
export function isOfflineStorageError(value: unknown): value is OfflineStorageError {
  return value instanceof OfflineStorageError;
}

/** Structural check for a localStorage-compatible object. Never throws. */
export function isStorageLike(value: unknown): value is StorageLike {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<StorageLike>;
  return (
    typeof candidate.getItem === 'function' &&
    typeof candidate.setItem === 'function' &&
    typeof candidate.removeItem === 'function'
  );
}

/** Creates an in-memory `StorageLike` seeded with optional initial entries. */
export function createMemoryStorage(
  initial: Readonly<Record<string, string>> = {},
): StorageLike {
  const entries = new Map<string, string>();
  for (const [key, value] of Object.entries(initial)) {
    entries.set(key, String(value));
  }
  return {
    getItem(key: string): string | null {
      const value = entries.get(String(key));
      return value === undefined ? null : value;
    },
    setItem(key: string, value: string): void {
      entries.set(String(key), String(value));
    },
    removeItem(key: string): void {
      entries.delete(String(key));
    },
  };
}

/**
 * Safely resolves a `localStorage`-compatible store from `scope` (defaults to
 * the global object). Returns `null` when storage is missing or blocked
 * (private-mode security errors, server-side rendering, tests).
 */
export function resolveLocalStorage(scope: unknown = globalThis): StorageLike | null {
  try {
    if (scope === null || typeof scope !== 'object') return null;
    const candidate = (scope as { localStorage?: unknown }).localStorage;
    return isStorageLike(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Record types                                                               */
/* -------------------------------------------------------------------------- */

export interface OfflineSavedRecipe {
  readonly schemaVersion: typeof OFFLINE_STORAGE_SCHEMA_VERSION;
  readonly id: string;
  readonly locale: LocaleCode;
  readonly title: string;
  readonly url: string | null;
  readonly summary: string | null;
  readonly tags: readonly string[];
  /** Full recipe content needed to render and cook without the network. */
  readonly snapshot: unknown;
  readonly savedAt: string;
  readonly updatedAt: string;
}

export interface SaveRecipeInput {
  readonly id: string;
  readonly title: string;
  readonly locale?: string | null;
  /** Same-origin path of the recipe page, cached by the service worker. */
  readonly url?: string | null;
  readonly summary?: string | null;
  readonly tags?: readonly string[];
  readonly snapshot: unknown;
  readonly savedAt?: string | Date;
}

export type CookingTimerStatus = 'running' | 'paused' | 'done';
export type CookingSessionStatus = 'in_progress' | 'completed';

export interface CookingTimer {
  readonly id: string;
  readonly label: string;
  readonly durationSeconds: number;
  readonly remainingSeconds: number;
  readonly status: CookingTimerStatus;
}

export interface OfflineCookingSession {
  readonly schemaVersion: typeof OFFLINE_STORAGE_SCHEMA_VERSION;
  readonly recipeId: string;
  readonly locale: LocaleCode;
  readonly title: string;
  readonly status: CookingSessionStatus;
  readonly currentStepIndex: number;
  readonly totalSteps: number;
  readonly completedStepIds: readonly string[];
  readonly checkedIngredientIds: readonly string[];
  readonly timers: readonly CookingTimer[];
  readonly servings: number | null;
  readonly startedAt: string;
  readonly updatedAt: string;
}

export interface SaveCookingSessionInput {
  readonly recipeId: string;
  readonly title?: string;
  readonly locale?: string | null;
  readonly status?: CookingSessionStatus;
  readonly currentStepIndex?: number;
  readonly totalSteps?: number;
  readonly completedStepIds?: readonly string[];
  readonly checkedIngredientIds?: readonly string[];
  readonly timers?: readonly CookingTimer[];
  readonly servings?: number | null;
  readonly startedAt?: string | Date;
}

export interface CookingSessionPatch {
  readonly currentStepIndex?: number;
  readonly totalSteps?: number;
  readonly completedStepIds?: readonly string[];
  readonly checkedIngredientIds?: readonly string[];
  readonly timers?: readonly CookingTimer[];
  readonly servings?: number | null;
  readonly status?: CookingSessionStatus;
}

export interface OfflineStorageOptions {
  /** Injectable clock used for `savedAt` / `updatedAt` timestamps. */
  readonly now?: () => Date;
}

export interface OfflineStorageSummary {
  readonly savedRecipes: number;
  readonly cookingSessions: number;
  readonly inProgressSessions: number;
}

/* -------------------------------------------------------------------------- */
/* Validation helpers                                                         */
/* -------------------------------------------------------------------------- */

function fail(message: string): never {
  throw new OfflineStorageError('INVALID_INPUT', message);
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${label} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > 200) fail(`${label} must be at most 200 characters.`);
  return trimmed;
}

function normalizeTitle(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${label} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > 300) fail(`${label} must be at most 300 characters.`);
  return trimmed;
}

function normalizeOptionalText(
  value: unknown,
  label: string,
  maxLength: number,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail(`${label} must be a string when provided.`);
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > maxLength) {
    fail(`${label} must be at most ${maxLength} characters.`);
  }
  return trimmed;
}

function normalizeTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail('tags must be an array of strings.');
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') fail('tags must contain only strings.');
    const trimmed = item.trim();
    if (trimmed === '') continue;
    if (trimmed.length > 60) fail('Each tag must be at most 60 characters.');
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  if (result.length > 40) fail('At most 40 tags can be stored.');
  return result;
}

function normalizeSameOriginUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail('url must be a string when provided.');
  const trimmed = value.trim();
  if (trimmed === '') return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    fail('url must not contain whitespace or control characters.');
  }
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    fail('url must be a same-origin root-relative path.');
  }
  if (trimmed.includes('\\') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    fail('url must be a same-origin root-relative path.');
  }
  if (trimmed.includes('..')) fail('url must not contain traversal segments.');
  return trimmed;
}

function normalizeDate(value: unknown, label: string): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) fail(`${label} is not a valid date.`);
    return value.toISOString();
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  fail(`${label} is not a valid date.`);
}

function normalizeStepIndex(value: unknown, totalSteps: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail('currentStepIndex must be a non-negative integer.');
  }
  if (value > totalSteps) {
    fail('currentStepIndex must not exceed totalSteps.');
  }
  return value;
}

function normalizeTotalSteps(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail('totalSteps must be a non-negative integer.');
  }
  if (value > 10000) fail('totalSteps is unreasonably large.');
  return value;
}

function normalizeStringIdList(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(`${label} must be an array of ids.`);
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') fail(`${label} must contain only strings.`);
    const trimmed = item.trim();
    if (trimmed === '') fail(`${label} must not contain empty ids.`);
    if (trimmed.length > 200) fail(`${label} entries must be at most 200 characters.`);
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  if (result.length > 2000) fail(`${label} contains too many entries.`);
  return result;
}

const TIMER_STATUSES: readonly CookingTimerStatus[] = ['running', 'paused', 'done'];
const SESSION_STATUSES: readonly CookingSessionStatus[] = ['in_progress', 'completed'];

function normalizeSessionStatus(value: unknown, fallback: CookingSessionStatus): CookingSessionStatus {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string' && (SESSION_STATUSES as readonly string[]).includes(value)) {
    return value as CookingSessionStatus;
  }
  fail("status must be 'in_progress' or 'completed'.");
}

function normalizeTimer(value: unknown): CookingTimer {
  if (value === null || typeof value !== 'object') fail('Each timer must be an object.');
  const timer = value as Partial<CookingTimer>;
  const id = requireId(timer.id, 'timer.id');
  const label = normalizeTitle(timer.label, 'timer.label');
  const durationSeconds = timer.durationSeconds;
  if (
    typeof durationSeconds !== 'number' ||
    !Number.isInteger(durationSeconds) ||
    durationSeconds <= 0 ||
    durationSeconds > 86400
  ) {
    fail('timer.durationSeconds must be an integer between 1 and 86400.');
  }
  const remainingSeconds = timer.remainingSeconds;
  if (
    typeof remainingSeconds !== 'number' ||
    !Number.isInteger(remainingSeconds) ||
    remainingSeconds < 0 ||
    remainingSeconds > durationSeconds
  ) {
    fail('timer.remainingSeconds must be an integer between 0 and durationSeconds.');
  }
  const status = timer.status;
  if (typeof status !== 'string' || !(TIMER_STATUSES as readonly string[]).includes(status)) {
    fail("timer.status must be 'running', 'paused' or 'done'.");
  }
  return {
    id,
    label,
    durationSeconds,
    remainingSeconds,
    status: status as CookingTimerStatus,
  };
}

function normalizeTimers(value: unknown): CookingTimer[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail('timers must be an array.');
  const result: CookingTimer[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const timer = normalizeTimer(item);
    if (seen.has(timer.id)) fail('timers must not contain duplicate ids.');
    seen.add(timer.id);
    result.push(timer);
  }
  if (result.length > 100) fail('At most 100 timers can be stored per session.');
  return result;
}

function normalizeServings(value: unknown, fallback: number | null): number | null {
  if (value === undefined) return fallback;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 10000) {
    fail('servings must be a positive number or null.');
  }
  return value;
}

function serializeSnapshot(value: unknown): unknown {
  if (value === undefined) fail('snapshot is required and must be JSON-serialisable.');
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    fail('snapshot must be JSON-serialisable.');
  }
  if (json === undefined) fail('snapshot must be JSON-serialisable.');
  return JSON.parse(json as string) as unknown;
}

/* -------------------------------------------------------------------------- */
/* Stored record coercion (defensive reads)                                   */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function coerceStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    result.push(item);
  }
  return result;
}

function coerceSavedRecipe(value: unknown): OfflineSavedRecipe | null {
  if (!isPlainObject(value)) return null;
  if (value.schemaVersion !== OFFLINE_STORAGE_SCHEMA_VERSION) return null;
  if (typeof value.id !== 'string' || value.id === '') return null;
  if (typeof value.title !== 'string') return null;
  if (!isLocaleCode(value.locale)) return null;
  if (typeof value.savedAt !== 'string' || typeof value.updatedAt !== 'string') return null;
  if (value.url !== null && typeof value.url !== 'string') return null;
  if (value.summary !== null && typeof value.summary !== 'string') return null;
  const tags = coerceStringArray(value.tags);
  if (tags === null) return null;
  return {
    schemaVersion: OFFLINE_STORAGE_SCHEMA_VERSION,
    id: value.id,
    locale: value.locale,
    title: value.title,
    url: value.url,
    summary: value.summary,
    tags,
    snapshot: value.snapshot,
    savedAt: value.savedAt,
    updatedAt: value.updatedAt,
  };
}

function coerceTimer(value: unknown): CookingTimer | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.id !== 'string' || typeof value.label !== 'string') return null;
  if (typeof value.durationSeconds !== 'number' || typeof value.remainingSeconds !== 'number') {
    return null;
  }
  if (typeof value.status !== 'string') return null;
  if (!(TIMER_STATUSES as readonly string[]).includes(value.status)) return null;
  return {
    id: value.id,
    label: value.label,
    durationSeconds: value.durationSeconds,
    remainingSeconds: value.remainingSeconds,
    status: value.status as CookingTimerStatus,
  };
}

function coerceCookingSession(value: unknown): OfflineCookingSession | null {
  if (!isPlainObject(value)) return null;
  if (value.schemaVersion !== OFFLINE_STORAGE_SCHEMA_VERSION) return null;
  if (typeof value.recipeId !== 'string' || value.recipeId === '') return null;
  if (typeof value.title !== 'string') return null;
  if (!isLocaleCode(value.locale)) return null;
  if (typeof value.status !== 'string') return null;
  if (!(SESSION_STATUSES as readonly string[]).includes(value.status)) return null;
  if (typeof value.currentStepIndex !== 'number' || typeof value.totalSteps !== 'number') return null;
  if (typeof value.servings !== 'number' && value.servings !== null) return null;
  if (typeof value.startedAt !== 'string' || typeof value.updatedAt !== 'string') return null;
  const completedStepIds = coerceStringArray(value.completedStepIds);
  const checkedIngredientIds = coerceStringArray(value.checkedIngredientIds);
  if (completedStepIds === null || checkedIngredientIds === null) return null;
  if (!Array.isArray(value.timers)) return null;
  const timers: CookingTimer[] = [];
  for (const item of value.timers) {
    const timer = coerceTimer(item);
    if (timer === null) return null;
    timers.push(timer);
  }
  return {
    schemaVersion: OFFLINE_STORAGE_SCHEMA_VERSION,
    recipeId: value.recipeId,
    locale: value.locale,
    title: value.title,
    status: value.status as CookingSessionStatus,
    currentStepIndex: value.currentStepIndex,
    totalSteps: value.totalSteps,
    completedStepIds,
    checkedIngredientIds,
    timers,
    servings: value.servings,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
  };
}

function compareDescending(a: string, b: string, tieA: string, tieB: string): number {
  if (a !== b) return a < b ? 1 : -1;
  return tieA < tieB ? -1 : tieA > tieB ? 1 : 0;
}

/* -------------------------------------------------------------------------- */
/* Adapter                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Local-storage adapter for saved recipes and in-progress cooking sessions.
 * Constructing it validates the storage surface; it performs no I/O until a
 * method is called.
 */
export class OfflineStorageAdapter {
  private readonly storage: StorageLike;
  private readonly clock: () => Date;

  constructor(storage: StorageLike, options: OfflineStorageOptions = {}) {
    if (!isStorageLike(storage)) {
      throw new OfflineStorageError(
        'STORAGE_UNAVAILABLE',
        'A localStorage-compatible storage object is required.',
      );
    }
    this.storage = storage;
    this.clock = options.now ?? (() => new Date());
  }

  private nowIso(): string {
    const date = this.clock();
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
      throw new OfflineStorageError('STORAGE_UNAVAILABLE', 'Injected clock returned an invalid date.');
    }
    return date.toISOString();
  }

  private readRaw(key: string): string | null {
    try {
      return this.storage.getItem(key);
    } catch {
      throw new OfflineStorageError(
        'STORAGE_UNAVAILABLE',
        'Local storage could not be read.',
      );
    }
  }

  private writeRaw(key: string, value: string): void {
    try {
      this.storage.setItem(key, value);
    } catch {
      throw new OfflineStorageError(
        'STORAGE_WRITE_FAILED',
        'Local storage could not be written (it may be full or unavailable).',
      );
    }
  }

  private removeRaw(key: string): void {
    try {
      this.storage.removeItem(key);
    } catch {
      throw new OfflineStorageError(
        'STORAGE_UNAVAILABLE',
        'Local storage could not be modified.',
      );
    }
  }

  private readJson(key: string): unknown {
    const raw = this.readRaw(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }

  private readIndex(key: string): string[] {
    const value = this.readJson(key);
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of value) {
      if (typeof item === 'string' && item !== '' && !seen.has(item)) {
        seen.add(item);
        result.push(item);
      }
    }
    return result;
  }

  private writeIndex(key: string, ids: readonly string[]): void {
    this.writeRaw(key, JSON.stringify(ids));
  }

  private static recipeKey(id: string): string {
    return `${OFFLINE_STORAGE_KEYS.savedRecipePrefix}${encodeURIComponent(id)}`;
  }

  private static sessionKey(recipeId: string): string {
    return `${OFFLINE_STORAGE_KEYS.cookingSessionPrefix}${encodeURIComponent(recipeId)}`;
  }

  /* ------------------------------ Saved recipes ------------------------- */

  /**
   * Saves or updates a recipe snapshot for offline use. Re-saving an existing
   * id preserves its original `savedAt` unless an explicit value is passed.
   */
  saveRecipe(input: SaveRecipeInput): OfflineSavedRecipe {
    if (!isPlainObject(input)) fail('Recipe input must be an object.');
    const id = requireId(input.id, 'id');
    const title = normalizeTitle(input.title, 'title');
    const locale: LocaleCode = isLocaleCode(input.locale)
      ? input.locale
      : resolveLocaleCode(input.locale);
    const url = normalizeSameOriginUrl(input.url);
    const summary = normalizeOptionalText(input.summary, 'summary', 2000);
    const tags = normalizeTags(input.tags);
    const snapshot = serializeSnapshot(input.snapshot);

    const existing = this.getSavedRecipe(id);
    const now = this.nowIso();
    const savedAt =
      input.savedAt === undefined
        ? existing === null
          ? now
          : existing.savedAt
        : normalizeDate(input.savedAt, 'savedAt');

    const record: OfflineSavedRecipe = {
      schemaVersion: OFFLINE_STORAGE_SCHEMA_VERSION,
      id,
      locale,
      title,
      url,
      summary,
      tags,
      snapshot,
      savedAt,
      updatedAt: now,
    };
    this.writeRaw(OfflineStorageAdapter.recipeKey(id), JSON.stringify(record));
    const index = this.readIndex(OFFLINE_STORAGE_KEYS.savedRecipeIndex);
    if (!index.includes(id)) {
      index.push(id);
      this.writeIndex(OFFLINE_STORAGE_KEYS.savedRecipeIndex, index);
    }
    return record;
  }

  /** Returns a saved recipe or `null` when absent or unreadable. */
  getSavedRecipe(id: unknown): OfflineSavedRecipe | null {
    if (typeof id !== 'string' || id.trim() === '') return null;
    const value = this.readJson(OfflineStorageAdapter.recipeKey(id.trim()));
    if (value === null) return null;
    return coerceSavedRecipe(value);
  }

  /** True when a readable saved recipe exists for `id`. */
  hasSavedRecipe(id: unknown): boolean {
    return this.getSavedRecipe(id) !== null;
  }

  /** Lists saved recipes, most recently saved first. */
  listSavedRecipes(): OfflineSavedRecipe[] {
    const index = this.readIndex(OFFLINE_STORAGE_KEYS.savedRecipeIndex);
    const records: OfflineSavedRecipe[] = [];
    for (const id of index) {
      const record = this.getSavedRecipe(id);
      if (record !== null) records.push(record);
    }
    records.sort((a, b) => compareDescending(a.savedAt, b.savedAt, a.id, b.id));
    return records;
  }

  /** Removes a saved recipe; returns `true` when a record existed. */
  removeSavedRecipe(id: unknown): boolean {
    if (typeof id !== 'string' || id.trim() === '') return false;
    const key = id.trim();
    const existed = this.getSavedRecipe(key) !== null;
    this.removeRaw(OfflineStorageAdapter.recipeKey(key));
    const index = this.readIndex(OFFLINE_STORAGE_KEYS.savedRecipeIndex);
    const next = index.filter((entry) => entry !== key);
    if (next.length !== index.length) {
      this.writeIndex(OFFLINE_STORAGE_KEYS.savedRecipeIndex, next);
    }
    return existed;
  }

  /** Removes every saved recipe without touching cooking sessions. */
  clearSavedRecipes(): number {
    const ids = this.readIndex(OFFLINE_STORAGE_KEYS.savedRecipeIndex);
    let removed = 0;
    for (const id of ids) {
      if (this.getSavedRecipe(id) !== null) removed += 1;
      this.removeRaw(OfflineStorageAdapter.recipeKey(id));
    }
    this.writeIndex(OFFLINE_STORAGE_KEYS.savedRecipeIndex, []);
    return removed;
  }

  /* --------------------------- Cooking sessions ------------------------- */

  /**
   * Creates or updates an in-progress cooking session. On update, fields not
   * present in `input` keep their stored values, `startedAt` is preserved and
   * `updatedAt` is refreshed.
   */
  saveCookingSession(input: SaveCookingSessionInput): OfflineCookingSession {
    if (!isPlainObject(input)) fail('Cooking session input must be an object.');
    const recipeId = requireId(input.recipeId, 'recipeId');
    const existing = this.getCookingSession(recipeId);
    const now = this.nowIso();

    const title =
      input.title === undefined
        ? existing === null
          ? fail('title is required when starting a cooking session.')
          : existing.title
        : normalizeTitle(input.title, 'title');
    const locale: LocaleCode =
      input.locale === undefined || input.locale === null
        ? existing === null
          ? 'en'
          : existing.locale
        : isLocaleCode(input.locale)
          ? input.locale
          : resolveLocaleCode(input.locale);
    const totalSteps =
      input.totalSteps === undefined
        ? existing === null
          ? fail('totalSteps is required when starting a cooking session.')
          : existing.totalSteps
        : normalizeTotalSteps(input.totalSteps);
    const currentStepIndex = normalizeStepIndex(
      input.currentStepIndex === undefined
        ? existing === null
          ? 0
          : existing.currentStepIndex
        : input.currentStepIndex,
      totalSteps,
    );
    const completedStepIds =
      input.completedStepIds === undefined
        ? existing === null
          ? []
          : [...existing.completedStepIds]
        : normalizeStringIdList(input.completedStepIds, 'completedStepIds');
    const checkedIngredientIds =
      input.checkedIngredientIds === undefined
        ? existing === null
          ? []
          : [...existing.checkedIngredientIds]
        : normalizeStringIdList(input.checkedIngredientIds, 'checkedIngredientIds');
    const timers =
      input.timers === undefined
        ? existing === null
          ? []
          : existing.timers.map((timer) => ({ ...timer }))
        : normalizeTimers(input.timers);
    const servings = normalizeServings(
      input.servings,
      existing === null ? null : existing.servings,
    );
    const status = normalizeSessionStatus(
      input.status,
      existing === null ? 'in_progress' : existing.status,
    );
    const startedAt =
      existing !== null
        ? existing.startedAt
        : input.startedAt === undefined
          ? now
          : normalizeDate(input.startedAt, 'startedAt');

    const session: OfflineCookingSession = {
      schemaVersion: OFFLINE_STORAGE_SCHEMA_VERSION,
      recipeId,
      locale,
      title,
      status,
      currentStepIndex,
      totalSteps,
      completedStepIds,
      checkedIngredientIds,
      timers,
      servings,
      startedAt,
      updatedAt: now,
    };
    this.writeRaw(OfflineStorageAdapter.sessionKey(recipeId), JSON.stringify(session));
    const index = this.readIndex(OFFLINE_STORAGE_KEYS.cookingSessionIndex);
    if (!index.includes(recipeId)) {
      index.push(recipeId);
      this.writeIndex(OFFLINE_STORAGE_KEYS.cookingSessionIndex, index);
    }
    return session;
  }

  /** Applies a partial progress update to an existing session. */
  updateCookingSession(
    recipeId: string,
    patch: CookingSessionPatch,
  ): OfflineCookingSession {
    const id = requireId(recipeId, 'recipeId');
    if (!isPlainObject(patch)) fail('Cooking session patch must be an object.');
    const existing = this.getCookingSession(id);
    if (existing === null) {
      throw new OfflineStorageError(
        'NOT_FOUND',
        'No cooking session exists for this recipe.',
      );
    }
    const totalSteps =
      patch.totalSteps === undefined ? existing.totalSteps : normalizeTotalSteps(patch.totalSteps);
    const currentStepIndex = normalizeStepIndex(
      patch.currentStepIndex === undefined ? existing.currentStepIndex : patch.currentStepIndex,
      totalSteps,
    );
    const session: OfflineCookingSession = {
      schemaVersion: OFFLINE_STORAGE_SCHEMA_VERSION,
      recipeId: id,
      locale: existing.locale,
      title: existing.title,
      status: normalizeSessionStatus(patch.status, existing.status),
      currentStepIndex,
      totalSteps,
      completedStepIds:
        patch.completedStepIds === undefined
          ? existing.completedStepIds
          : normalizeStringIdList(patch.completedStepIds, 'completedStepIds'),
      checkedIngredientIds:
        patch.checkedIngredientIds === undefined
          ? existing.checkedIngredientIds
          : normalizeStringIdList(patch.checkedIngredientIds, 'checkedIngredientIds'),
      timers:
        patch.timers === undefined
          ? existing.timers
          : normalizeTimers(patch.timers),
      servings: normalizeServings(patch.servings, existing.servings),
      startedAt: existing.startedAt,
      updatedAt: this.nowIso(),
    };
    this.writeRaw(OfflineStorageAdapter.sessionKey(id), JSON.stringify(session));
    return session;
  }

  /** Returns an in-progress or completed session, or `null`. */
  getCookingSession(recipeId: unknown): OfflineCookingSession | null {
    if (typeof recipeId !== 'string' || recipeId.trim() === '') return null;
    const value = this.readJson(
      OfflineStorageAdapter.sessionKey(recipeId.trim()),
    );
    if (value === null) return null;
    return coerceCookingSession(value);
  }

  /** Lists all cooking sessions, most recently updated first. */
  listCookingSessions(): OfflineCookingSession[] {
    const index = this.readIndex(OFFLINE_STORAGE_KEYS.cookingSessionIndex);
    const sessions: OfflineCookingSession[] = [];
    for (const recipeId of index) {
      const session = this.getCookingSession(recipeId);
      if (session !== null) sessions.push(session);
    }
    sessions.sort((a, b) =>
      compareDescending(a.updatedAt, b.updatedAt, a.recipeId, b.recipeId),
    );
    return sessions;
  }

  /** Returns only sessions that are still in progress. */
  listInProgressCookingSessions(): OfflineCookingSession[] {
    return this.listCookingSessions().filter((session) => session.status === 'in_progress');
  }

  /** Removes a cooking session; returns `true` when one existed. */
  removeCookingSession(recipeId: unknown): boolean {
    if (typeof recipeId !== 'string' || recipeId.trim() === '') return false;
    const key = recipeId.trim();
    const existed = this.getCookingSession(key) !== null;
    this.removeRaw(OfflineStorageAdapter.sessionKey(key));
    const index = this.readIndex(OFFLINE_STORAGE_KEYS.cookingSessionIndex);
    const next = index.filter((entry) => entry !== key);
    if (next.length !== index.length) {
      this.writeIndex(OFFLINE_STORAGE_KEYS.cookingSessionIndex, next);
    }
    return existed;
  }

  /** Removes every cooking session without touching saved recipes. */
  clearCookingSessions(): number {
    const ids = this.readIndex(OFFLINE_STORAGE_KEYS.cookingSessionIndex);
    let removed = 0;
    for (const id of ids) {
      if (this.getCookingSession(id) !== null) removed += 1;
      this.removeRaw(OfflineStorageAdapter.sessionKey(id));
    }
    this.writeIndex(OFFLINE_STORAGE_KEYS.cookingSessionIndex, []);
    return removed;
  }

  /* ------------------------------- Summary ------------------------------ */

  /** Returns counts used by offline UI and diagnostics. */
  getSummary(): OfflineStorageSummary {
    const sessions = this.listCookingSessions();
    return {
      savedRecipes: this.listSavedRecipes().length,
      cookingSessions: sessions.length,
      inProgressSessions: sessions.filter((session) => session.status === 'in_progress').length,
    };
  }
}

/**
 * Convenience factory: creates an adapter over `storage`, or over the
 * global `localStorage` when omitted. Throws `STORAGE_UNAVAILABLE` when no
 * storage exists (for example during server-side rendering).
 */
export function createOfflineStorage(
  storage?: StorageLike | null,
  options: OfflineStorageOptions = {},
): OfflineStorageAdapter {
  const resolved = storage ?? resolveLocalStorage();
  if (resolved === null) {
    throw new OfflineStorageError(
      'STORAGE_UNAVAILABLE',
      'Local storage is not available in this environment.',
    );
  }
  return new OfflineStorageAdapter(resolved, options);
}
