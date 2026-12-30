/**
 * Admin-editable runtime configuration (PRD sections 14, 23, 32).
 *
 * Backed by the `config` key/value table from migration 0006. Every read
 * queries SQLite and parses the stored `value_type`, and there is no in-memory
 * cache: a value changed through {@link AdminConfigRepository.set} is visible
 * to the very next read in the same process (and to any other connection)
 * without redeploying or restarting the application.
 *
 * Only actors holding `config.write` (super administrators and content
 * administrators) may change values. Every change is written together with an
 * `audit_log` row containing the previous and new state.
 *
 * Typed projections on top of the raw key/value store:
 *  - {@link AdminConfigRepository.readAccessRestrictions} — maintenance mode,
 *    registration/submission toggles, country restrictions.
 *  - {@link AdminConfigRepository.readAiSettings} — master AI switch, free and
 *    premium daily allowances, per-feature switches and retry attempts.
 */
import type { DatabaseSync } from 'node:sqlite';

import type { AdminActor } from '../domain/admin/permissions.ts';
import { assertAdminPermission } from '../domain/admin/permissions.ts';
import { appendAuditLog, ensureAuditLogTable } from './audit.repository.ts';
import { isoNow, withSavepoint } from './sql-utils.ts';

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const CONFIG_TABLE = 'config';

/** Idempotent DDL matching migration 0006. */
export const CONFIG_DDL = `
CREATE TABLE IF NOT EXISTS ${CONFIG_TABLE} (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  value_type TEXT NOT NULL DEFAULT 'string'
    CHECK (value_type IN ('string', 'number', 'boolean', 'json')),
  category TEXT NOT NULL DEFAULT 'general',
  description TEXT,
  is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
  updated_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_config_category ON ${CONFIG_TABLE} (category);
`;

/* -------------------------------------------------------------------------- */
/* Types and errors                                                           */
/* -------------------------------------------------------------------------- */

export const CONFIG_VALUE_TYPES = [
  'string',
  'number',
  'boolean',
  'json',
] as const;

export type ConfigValueType = (typeof CONFIG_VALUE_TYPES)[number];

/** Resolved view of one configuration row. `value` is parsed per its type. */
export interface ConfigEntry {
  readonly key: string;
  readonly value: unknown;
  /** Exact text stored in `config.value`. */
  readonly rawValue: string;
  readonly valueType: ConfigValueType;
  readonly category: string;
  readonly description: string | null;
  readonly isPublic: boolean;
  readonly updatedBy: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SetConfigInput {
  readonly key: string;
  readonly value: unknown;
  readonly valueType?: ConfigValueType;
  readonly category?: string;
  readonly description?: string | null;
  readonly isPublic?: boolean;
}

export interface ConfigListOptions {
  readonly category?: string;
  /** Only rows marked `is_public = 1` (safe to expose to clients). */
  readonly publicOnly?: boolean;
  /** Case-insensitive substring match on key, category or description. */
  readonly search?: string;
}

export type ConfigErrorCode =
  | 'INVALID_KEY'
  | 'INVALID_VALUE_TYPE'
  | 'INVALID_VALUE'
  | 'INVALID_CATEGORY';

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;

  constructor(code: ConfigErrorCode, message: string) {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
  }
}

export function isConfigError(error: unknown): error is ConfigError {
  return error instanceof ConfigError;
}

/* -------------------------------------------------------------------------- */
/* Redaction helper for potentially sensitive values                          */
/* -------------------------------------------------------------------------- */

function redactForAudit(entry: ConfigEntry | undefined): unknown {
  if (entry === undefined) return null;
  if (!entry.isPublic) {
    return {
      key: entry.key,
      category: entry.category,
      valueType: entry.valueType,
      isPublic: entry.isPublic,
      updatedBy: entry.updatedBy,
      // Non-public values are not copied into the audit log.
      redacted: true,
    };
  }
  return {
    key: entry.key,
    value: entry.value,
    valueType: entry.valueType,
    category: entry.category,
    isPublic: entry.isPublic,
    updatedBy: entry.updatedBy,
  };
}

/* -------------------------------------------------------------------------- */
/* Value validation and parsing                                               */
/* -------------------------------------------------------------------------- */

const KEY_PATTERN = /^[a-z][a-z0-9_.-]{0,99}$/;
const MAX_STRING_LENGTH = 100_000;

function isConfigValueType(value: unknown): value is ConfigValueType {
  return (
    typeof value === 'string' &&
    (CONFIG_VALUE_TYPES as readonly string[]).includes(value)
  );
}

/** Infers a storage type for a new key from the JavaScript value supplied. */
export function inferConfigValueType(value: unknown): ConfigValueType {
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'json';
}

function validateValueForType(
  value: unknown,
  valueType: ConfigValueType,
): void {
  switch (valueType) {
    case 'string': {
      if (typeof value !== 'string') {
        throw new ConfigError(
          'INVALID_VALUE',
          'A string configuration value must be a string.',
        );
      }
      if (value.length > MAX_STRING_LENGTH) {
        throw new ConfigError(
          'INVALID_VALUE',
          `String configuration values are limited to ${MAX_STRING_LENGTH} characters.`,
        );
      }
      return;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new ConfigError(
          'INVALID_VALUE',
          'A number configuration value must be a finite number.',
        );
      }
      return;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') {
        throw new ConfigError(
          'INVALID_VALUE',
          'A boolean configuration value must be true or false.',
        );
      }
      return;
    }
    case 'json': {
      try {
        const serialized = JSON.stringify(value);
        if (serialized === undefined) {
          throw new Error('not serializable');
        }
      } catch {
        throw new ConfigError(
          'INVALID_VALUE',
          'A json configuration value must be JSON-serializable.',
        );
      }
      return;
    }
  }
}

function serializeConfigValue(
  value: unknown,
  valueType: ConfigValueType,
): string {
  switch (valueType) {
    case 'string':
      return value as string;
    case 'number':
      return String(value);
    case 'boolean':
      return value === true ? 'true' : 'false';
    case 'json':
      return JSON.stringify(value);
  }
}

/** Parses a stored raw value according to its declared type. */
export function parseConfigValue(
  rawValue: string,
  valueType: ConfigValueType,
): unknown {
  switch (valueType) {
    case 'string':
      return rawValue;
    case 'number': {
      const parsed = Number(rawValue);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    case 'boolean':
      if (rawValue === 'true' || rawValue === '1') return true;
      if (rawValue === 'false' || rawValue === '0') return false;
      return undefined;
    case 'json': {
      try {
        return JSON.parse(rawValue);
      } catch {
        return undefined;
      }
    }
  }
}

function parseStrict(rawValue: string, valueType: ConfigValueType): unknown {
  const parsed = parseConfigValue(rawValue, valueType);
  if (parsed === undefined) {
    throw new ConfigError(
      'INVALID_VALUE',
      `Stored ${valueType} configuration value is not parseable.`,
    );
  }
  return parsed;
}

/* -------------------------------------------------------------------------- */
/* Row mapping                                                                */
/* -------------------------------------------------------------------------- */

interface ConfigRow {
  key: string;
  value: string;
  value_type: string;
  category: string;
  description: string | null;
  is_public: number;
  updated_by: number | null;
  created_at: string;
  updated_at: string;
}

function rowToEntry(row: ConfigRow): ConfigEntry {
  const valueType = isConfigValueType(row.value_type)
    ? row.value_type
    : 'string';
  return {
    key: String(row.key),
    value: parseConfigValue(String(row.value), valueType),
    rawValue: String(row.value),
    valueType,
    category: String(row.category),
    description: row.description === null ? null : String(row.description),
    isPublic: Number(row.is_public) === 1,
    updatedBy: row.updated_by === null ? null : Number(row.updated_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/* -------------------------------------------------------------------------- */
/* Typed projections: access restrictions and AI settings                     */
/* -------------------------------------------------------------------------- */

/** Keys read by {@link AdminConfigRepository.readAccessRestrictions}. */
export const ACCESS_CONFIG_KEYS = Object.freeze({
  maintenanceMode: 'maintenance_mode',
  registrationEnabled: 'registration_enabled',
  submissionsEnabled: 'submissions_enabled',
  guestBrowsingEnabled: 'guest_browsing_enabled',
  blockedCountries: 'access_blocked_countries',
});

export interface AccessRestrictions {
  /** When true public pages show a maintenance notice. */
  readonly maintenanceMode: boolean;
  /** When false new account registration is closed. */
  readonly registrationEnabled: boolean;
  /** When false user recipe submissions are closed. */
  readonly submissionsEnabled: boolean;
  /** When false only authenticated users may browse recipes. */
  readonly guestBrowsingEnabled: boolean;
  /** ISO 3166-1 alpha-2 codes restricted from access; empty means none. */
  readonly blockedCountries: readonly string[];
}

/** Defaults used when an access key is absent from `config`. */
export const ACCESS_CONFIG_DEFAULTS: AccessRestrictions = Object.freeze({
  maintenanceMode: false,
  registrationEnabled: true,
  submissionsEnabled: true,
  guestBrowsingEnabled: true,
  blockedCountries: Object.freeze([]),
});

/** AI capability identifiers used by quotas and feature switches. */
export const AI_FEATURES = [
  'assistant',
  'recipe_generation',
  'substitution',
  'meal_planning',
  'image_recognition',
] as const;

export type AiFeature = (typeof AI_FEATURES)[number];

/** Config key holding each feature's availability switch. */
export const AI_FEATURE_CONFIG_KEYS: Readonly<Record<AiFeature, string>> =
  Object.freeze({
    assistant: 'ai_assistant_enabled',
    recipe_generation: 'ai_recipe_generation_enabled',
    substitution: 'ai_substitution_enabled',
    meal_planning: 'ai_meal_planning_enabled',
    image_recognition: 'ai_image_recognition_enabled',
  });

export const AI_CONFIG_KEYS = Object.freeze({
  enabled: 'ai_enabled',
  freeDailyLimit: 'ai_free_daily_limit',
  premiumDailyLimit: 'ai_premium_daily_limit',
  defaultMaxAttempts: 'ai_default_max_attempts',
});

export interface AiSettings {
  readonly enabled: boolean;
  readonly freeDailyLimit: number;
  readonly premiumDailyLimit: number;
  readonly defaultMaxAttempts: number;
  readonly features: Readonly<Record<AiFeature, boolean>>;
}

function nonNegativeInteger(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function positiveInteger(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

export interface AdminConfigRepositoryOptions {
  /** Injectable clock for deterministic audit and update timestamps. */
  readonly now?: () => Date;
}

/**
 * SQLite-backed admin configuration repository over an open `DatabaseSync`.
 * Reads are always fresh; writes are permission-checked, validated, audited
 * and atomic.
 */
export class AdminConfigRepository {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, options: AdminConfigRepositoryOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
    this.db.exec(CONFIG_DDL);
    ensureAuditLogTable(this.db);
  }

  /* ------------------------------ Reads ---------------------------------- */

  /** Returns one configuration entry, or `undefined` when the key is absent. */
  get(key: string): ConfigEntry | undefined {
    if (typeof key !== 'string' || key === '') return undefined;
    const row = this.db
      .prepare(
        `SELECT key, value, value_type, category, description, is_public,
                updated_by, created_at, updated_at
           FROM ${CONFIG_TABLE}
          WHERE key = ?`,
      )
      .get(key) as unknown as ConfigRow | undefined;
    return row === undefined ? undefined : rowToEntry(row);
  }

  /** Returns the parsed value of `key`, or `undefined` when absent. */
  getOptional<T = unknown>(key: string): T | undefined {
    const entry = this.get(key);
    if (entry === undefined) return undefined;
    return parseStrict(entry.rawValue, entry.valueType) as T;
  }

  /**
   * Returns the parsed value of `key`, falling back when the key is absent or
   * its stored text cannot be parsed as the declared type.
   */
  getValue<T>(key: string, fallback: T): T {
    const entry = this.get(key);
    if (entry === undefined) return fallback;
    const parsed = parseConfigValue(entry.rawValue, entry.valueType);
    return parsed === undefined ? fallback : (parsed as T);
  }

  /** Lists entries ordered by key, optionally filtered. */
  list(options: ConfigListOptions = {}): ConfigEntry[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (options.category !== undefined) {
      clauses.push('category = ?');
      params.push(options.category);
    }
    if (options.publicOnly === true) {
      clauses.push('is_public = 1');
    }
    if (options.search !== undefined && options.search.trim() !== '') {
      const pattern = `%${options.search.trim().toLowerCase()}%`;
      clauses.push(
        "(lower(key) LIKE ? OR lower(category) LIKE ? OR lower(coalesce(description, '')) LIKE ?)",
      );
      params.push(pattern, pattern, pattern);
    }
    const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`;
    const rows = this.db
      .prepare(
        `SELECT key, value, value_type, category, description, is_public,
                updated_by, created_at, updated_at
           FROM ${CONFIG_TABLE}
           ${where}
          ORDER BY key ASC`,
      )
      .all(...params) as unknown as ConfigRow[];
    return rows.map(rowToEntry);
  }

  /** Current access restrictions, resolved fresh from `config`. */
  readAccessRestrictions(): AccessRestrictions {
    const rawCountries = this.getValue<unknown>(
      ACCESS_CONFIG_KEYS.blockedCountries,
      [],
    );
    const blockedCountries = Array.isArray(rawCountries)
      ? Object.freeze([
          ...new Set(
            rawCountries
              .filter((code): code is string => typeof code === 'string')
              .map((code) => code.trim().toUpperCase())
              .filter((code) => code.length > 0),
          ),
        ])
      : ACCESS_CONFIG_DEFAULTS.blockedCountries;

    return Object.freeze({
      maintenanceMode: this.getValue(
        ACCESS_CONFIG_KEYS.maintenanceMode,
        ACCESS_CONFIG_DEFAULTS.maintenanceMode,
      ),
      registrationEnabled: this.getValue(
        ACCESS_CONFIG_KEYS.registrationEnabled,
        ACCESS_CONFIG_DEFAULTS.registrationEnabled,
      ),
      submissionsEnabled: this.getValue(
        ACCESS_CONFIG_KEYS.submissionsEnabled,
        ACCESS_CONFIG_DEFAULTS.submissionsEnabled,
      ),
      guestBrowsingEnabled: this.getValue(
        ACCESS_CONFIG_KEYS.guestBrowsingEnabled,
        ACCESS_CONFIG_DEFAULTS.guestBrowsingEnabled,
      ),
      blockedCountries,
    });
  }

  /** Current AI limits, quotas and feature switches, resolved fresh. */
  readAiSettings(): AiSettings {
    const features = {} as Record<AiFeature, boolean>;
    for (const feature of AI_FEATURES) {
      features[feature] = this.getValue<boolean>(
        AI_FEATURE_CONFIG_KEYS[feature],
        true,
      );
    }
    return Object.freeze({
      enabled: this.getValue<boolean>(AI_CONFIG_KEYS.enabled, true),
      freeDailyLimit: nonNegativeInteger(
        this.getValue<unknown>(AI_CONFIG_KEYS.freeDailyLimit, 5),
        5,
      ),
      premiumDailyLimit: nonNegativeInteger(
        this.getValue<unknown>(AI_CONFIG_KEYS.premiumDailyLimit, 100),
        100,
      ),
      defaultMaxAttempts: positiveInteger(
        this.getValue<unknown>(AI_CONFIG_KEYS.defaultMaxAttempts, 3),
        3,
      ),
      features: Object.freeze(features),
    });
  }

  /* ------------------------------ Writes --------------------------------- */

  /**
   * Creates or updates a configuration value. Requires `config.write`.
   *
   * The new value is stored in the same savepoint as its audit entry, so a
   * rejected write leaves both the configuration and the audit trail
   * untouched.
   */
  set(actor: AdminActor, input: SetConfigInput): ConfigEntry {
    assertAdminPermission(actor, 'config.write');

    if (input === null || typeof input !== 'object') {
      throw new ConfigError('INVALID_KEY', 'Configuration input must be an object.');
    }
    if (typeof input.key !== 'string' || !KEY_PATTERN.test(input.key)) {
      throw new ConfigError(
        'INVALID_KEY',
        'Configuration keys must start with a lowercase letter and contain only a-z, 0-9, underscore, dot or hyphen (max 100 characters).',
      );
    }
    const key = input.key;

    if (input.valueType !== undefined && !isConfigValueType(input.valueType)) {
      throw new ConfigError(
        'INVALID_VALUE_TYPE',
        `valueType must be one of: ${CONFIG_VALUE_TYPES.join(', ')}.`,
      );
    }

    if (
      input.category !== undefined &&
      (typeof input.category !== 'string' ||
        input.category.trim() === '' ||
        input.category.trim().length > 50)
    ) {
      throw new ConfigError(
        'INVALID_CATEGORY',
        'Category must be a non-empty string of at most 50 characters.',
      );
    }

    if (
      input.description !== undefined &&
      input.description !== null &&
      typeof input.description !== 'string'
    ) {
      throw new ConfigError(
        'INVALID_VALUE',
        'Description must be a string or null.',
      );
    }

    if (input.isPublic !== undefined && typeof input.isPublic !== 'boolean') {
      throw new ConfigError(
        'INVALID_VALUE',
        'isPublic must be a boolean.',
      );
    }

    return withSavepoint(this.db, () => {
      const existing = this.get(key);
      const valueType: ConfigValueType =
        input.valueType ?? existing?.valueType ?? inferConfigValueType(input.value);
      validateValueForType(input.value, valueType);
      const rawValue = serializeConfigValue(input.value, valueType);
      const category =
        input.category !== undefined
          ? input.category.trim()
          : (existing?.category ?? 'general');
      const description =
        input.description !== undefined
          ? input.description
          : (existing?.description ?? null);
      const isPublic =
        input.isPublic !== undefined
          ? input.isPublic
          : (existing?.isPublic ?? false);
      const timestamp = isoNow(this.now);

      this.db
        .prepare(
          `INSERT INTO ${CONFIG_TABLE}
             (key, value, value_type, category, description, is_public,
              updated_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value = excluded.value,
             value_type = excluded.value_type,
             category = excluded.category,
             description = excluded.description,
             is_public = excluded.is_public,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`,
        )
        .run(
          key,
          rawValue,
          valueType,
          category,
          description,
          isPublic ? 1 : 0,
          actor.id,
          timestamp,
          timestamp,
        );

      const saved = this.get(key);
      // `get` must succeed immediately after the upsert; assert for types.
      if (saved === undefined) {
        throw new ConfigError('INVALID_KEY', `Configuration key ${key} was not stored.`);
      }

      appendAuditLog(
        this.db,
        {
          actorId: actor.id,
          action: existing === undefined ? 'config.create' : 'config.update',
          entityType: 'config',
          entityId: key,
          beforeState: redactForAudit(existing),
          afterState: redactForAudit(saved),
          createdAt: timestamp,
        },
        this.now,
      );

      return saved;
    });
  }

  /** Convenience wrapper used by tests and admin controllers for JSON keys. */
  setJson(actor: AdminActor, key: string, value: unknown): ConfigEntry {
    return this.set(actor, { key, value, valueType: 'json' });
  }
}
