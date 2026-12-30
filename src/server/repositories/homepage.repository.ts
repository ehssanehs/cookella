/**
 * Admin management of homepage modules and featured-item overrides
 * (PRD sections 3, 23, 27).
 *
 * Uses the `homepage_modules` table from migration 0008 and owns one
 * additional table, `homepage_module_items`, created idempotently:
 *
 *  - `homepage_modules` holds each section's key, kind, bilingual title and
 *    subtitle, ordering position, active flag, optional scheduling window and
 *    JSON config (e.g. `{ "limit": 4 }`).
 *  - `homepage_module_items` holds ordered editorial overrides: a module can
 *    pin specific recipes, countries, categories or collections in an explicit
 *    order. When a module has override items the public assembly uses them
 *    instead of the computed default selection.
 *
 * Every write requires `homepage.write`, validates its input, runs in one
 * savepoint with an `audit_log` entry, and is immediately visible to the next
 * `HomepageRepository.list` / `assembleHomepage` call.
 */
import type { DatabaseSync } from 'node:sqlite';

import type { AdminActor } from '../domain/admin/permissions.ts';
import { assertAdminPermission } from '../domain/admin/permissions.ts';
import { appendAuditLog, ensureAuditLogTable } from './audit.repository.ts';
import { isPlainObject, isoNow, withSavepoint } from './sql-utils.ts';

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const HOMEPAGE_MODULES_TABLE = 'homepage_modules';
export const HOMEPAGE_MODULE_ITEMS_TABLE = 'homepage_module_items';

/** Module kinds declared by the `homepage_modules.kind` CHECK constraint. */
export const HOMEPAGE_MODULE_KINDS = [
  'hero',
  'featured_cuisines',
  'trending',
  'new',
  'seasonal',
  'collections',
  'search_prompt',
  'custom',
] as const;

export type HomepageModuleKind = (typeof HOMEPAGE_MODULE_KINDS)[number];

/** Entity types addressable by featured-item overrides. */
export const HOMEPAGE_FEATURED_ENTITY_TYPES = [
  'recipe',
  'country',
  'category',
  'collection',
] as const;

export type FeaturedEntityType =
  (typeof HOMEPAGE_FEATURED_ENTITY_TYPES)[number];

/** Idempotent DDL: existing `homepage_modules` plus the owned items table. */
export const HOMEPAGE_DDL = `
CREATE TABLE IF NOT EXISTS ${HOMEPAGE_MODULES_TABLE} (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL
    CHECK (kind IN ('hero', 'featured_cuisines', 'trending', 'new', 'seasonal',
                    'collections', 'search_prompt', 'custom')),
  title_en TEXT NOT NULL,
  title_fa TEXT NOT NULL,
  subtitle_en TEXT,
  subtitle_fa TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  config TEXT NOT NULL DEFAULT '{}',
  starts_at TEXT,
  ends_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_homepage_modules_position
  ON ${HOMEPAGE_MODULES_TABLE} (position);
CREATE INDEX IF NOT EXISTS idx_homepage_modules_is_active
  ON ${HOMEPAGE_MODULES_TABLE} (is_active);

CREATE TABLE IF NOT EXISTS ${HOMEPAGE_MODULE_ITEMS_TABLE} (
  id INTEGER PRIMARY KEY,
  module_key TEXT NOT NULL
    REFERENCES ${HOMEPAGE_MODULES_TABLE} (key) ON DELETE CASCADE,
  entity_type TEXT NOT NULL
    CHECK (entity_type IN ('recipe', 'country', 'category', 'collection')),
  entity_ref TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (module_key, entity_type, entity_ref)
);
CREATE INDEX IF NOT EXISTS idx_homepage_module_items_order
  ON ${HOMEPAGE_MODULE_ITEMS_TABLE} (module_key, position);
`;

/* -------------------------------------------------------------------------- */
/* Types and errors                                                           */
/* -------------------------------------------------------------------------- */

export interface FeaturedItem {
  readonly moduleKey: string;
  readonly entityType: FeaturedEntityType;
  readonly entityRef: string;
  readonly position: number;
}

export interface HomepageModule {
  readonly id: number;
  readonly key: string;
  readonly kind: HomepageModuleKind;
  readonly titleEn: string;
  readonly titleFa: string;
  readonly subtitleEn: string | null;
  readonly subtitleFa: string | null;
  readonly position: number;
  readonly isActive: boolean;
  readonly config: Record<string, unknown>;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Ordered featured overrides attached to this module. */
  readonly items: readonly FeaturedItem[];
}

export interface FeaturedItemInput {
  readonly entityType: FeaturedEntityType | string;
  readonly entityRef: string;
}

export interface CreateHomepageModuleInput {
  readonly key: string;
  readonly kind: HomepageModuleKind | string;
  readonly titleEn: string;
  readonly titleFa: string;
  readonly subtitleEn?: string | null;
  readonly subtitleFa?: string | null;
  readonly position?: number;
  readonly isActive?: boolean;
  readonly config?: Record<string, unknown>;
  readonly startsAt?: string | null;
  readonly endsAt?: string | null;
}

export interface UpdateHomepageModuleInput {
  readonly kind?: HomepageModuleKind | string;
  readonly titleEn?: string;
  readonly titleFa?: string;
  readonly subtitleEn?: string | null;
  readonly subtitleFa?: string | null;
  readonly position?: number;
  readonly isActive?: boolean;
  readonly config?: Record<string, unknown>;
  readonly startsAt?: string | null;
  readonly endsAt?: string | null;
}

export interface HomepageListOptions {
  /** Include inactive modules (default true; public assembly passes false). */
  readonly includeInactive?: boolean;
}

export type HomepageErrorCode =
  | 'MODULE_NOT_FOUND'
  | 'MODULE_EXISTS'
  | 'INVALID_KEY'
  | 'INVALID_KIND'
  | 'INVALID_TITLE'
  | 'INVALID_SUBTITLE'
  | 'INVALID_POSITION'
  | 'INVALID_CONFIG'
  | 'INVALID_DATE'
  | 'INVALID_ITEMS'
  | 'INVALID_REORDER';

export class HomepageError extends Error {
  readonly code: HomepageErrorCode;

  constructor(code: HomepageErrorCode, message: string) {
    super(message);
    this.name = 'HomepageError';
    this.code = code;
  }
}

export function isHomepageError(error: unknown): error is HomepageError {
  return error instanceof HomepageError;
}

/* -------------------------------------------------------------------------- */
/* Validation helpers                                                         */
/* -------------------------------------------------------------------------- */

const MODULE_KEY_PATTERN = /^[a-z][a-z0-9-]{0,79}$/;
const MAX_TITLE_LENGTH = 200;
const MAX_SUBTITLE_LENGTH = 500;
const MAX_ITEMS_PER_MODULE = 50;

function isKind(value: unknown): value is HomepageModuleKind {
  return (
    typeof value === 'string' &&
    (HOMEPAGE_MODULE_KINDS as readonly string[]).includes(value)
  );
}

function isEntityType(value: unknown): value is FeaturedEntityType {
  return (
    typeof value === 'string' &&
    (HOMEPAGE_FEATURED_ENTITY_TYPES as readonly string[]).includes(value)
  );
}

function requireTitle(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.trim().length > MAX_TITLE_LENGTH
  ) {
    throw new HomepageError(
      'INVALID_TITLE',
      `${field} must be a non-empty string of at most ${MAX_TITLE_LENGTH} characters.`,
    );
  }
  return value.trim();
}

function optionalSubtitle(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.trim().length > MAX_SUBTITLE_LENGTH) {
    throw new HomepageError(
      'INVALID_SUBTITLE',
      `${field} must be null or a string of at most ${MAX_SUBTITLE_LENGTH} characters.`,
    );
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function requirePosition(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new HomepageError(
      'INVALID_POSITION',
      'Position must be a non-negative integer.',
    );
  }
  return value;
}

function optionalDate(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new HomepageError(
      'INVALID_DATE',
      `${field} must be null or an ISO-8601 date string.`,
    );
  }
  return value;
}

function requireConfig(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new HomepageError(
      'INVALID_CONFIG',
      'Module config must be a JSON object.',
    );
  }
  try {
    JSON.stringify(value);
  } catch {
    throw new HomepageError(
      'INVALID_CONFIG',
      'Module config must be JSON-serializable.',
    );
  }
  return value;
}

function parseConfig(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/* -------------------------------------------------------------------------- */
/* Row mapping                                                                */
/* -------------------------------------------------------------------------- */

interface ModuleRow {
  id: number;
  key: string;
  kind: string;
  title_en: string;
  title_fa: string;
  subtitle_en: string | null;
  subtitle_fa: string | null;
  position: number;
  is_active: number;
  config: string;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ItemRow {
  module_key: string;
  entity_type: string;
  entity_ref: string;
  position: number;
}

function rowToItem(row: ItemRow): FeaturedItem {
  return {
    moduleKey: String(row.module_key),
    entityType: row.entity_type as FeaturedEntityType,
    entityRef: String(row.entity_ref),
    position: Number(row.position),
  };
}

function rowToModule(row: ModuleRow, items: readonly FeaturedItem[]): HomepageModule {
  return {
    id: Number(row.id),
    key: String(row.key),
    kind: row.kind as HomepageModuleKind,
    titleEn: String(row.title_en),
    titleFa: String(row.title_fa),
    subtitleEn: row.subtitle_en === null ? null : String(row.subtitle_en),
    subtitleFa: row.subtitle_fa === null ? null : String(row.subtitle_fa),
    position: Number(row.position),
    isActive: Number(row.is_active) === 1,
    config: parseConfig(String(row.config)),
    startsAt: row.starts_at === null ? null : String(row.starts_at),
    endsAt: row.ends_at === null ? null : String(row.ends_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    items: Object.freeze([...items]),
  };
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

export interface HomepageRepositoryOptions {
  readonly now?: () => Date;
}

export class HomepageRepository {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, options: HomepageRepositoryOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
    this.db.exec(HOMEPAGE_DDL);
    ensureAuditLogTable(this.db);
  }

  /* ------------------------------- Reads --------------------------------- */

  /** Lists modules ordered by position (then id), each with its items. */
  list(options: HomepageListOptions = {}): HomepageModule[] {
    const includeInactive = options.includeInactive !== false;
    const where = includeInactive ? '' : 'WHERE is_active = 1';
    const rows = this.db
      .prepare(
        `SELECT id, key, kind, title_en, title_fa, subtitle_en, subtitle_fa,
                position, is_active, config, starts_at, ends_at,
                created_at, updated_at
           FROM ${HOMEPAGE_MODULES_TABLE}
           ${where}
          ORDER BY position ASC, id ASC`,
      )
      .all() as unknown as ModuleRow[];
    return rows.map((row) => rowToModule(row, this.listFeaturedItems(String(row.key))));
  }

  /** Returns one module with its items, or `undefined` when absent. */
  get(key: string): HomepageModule | undefined {
    if (typeof key !== 'string' || key === '') return undefined;
    const row = this.db
      .prepare(
        `SELECT id, key, kind, title_en, title_fa, subtitle_en, subtitle_fa,
                position, is_active, config, starts_at, ends_at,
                created_at, updated_at
           FROM ${HOMEPAGE_MODULES_TABLE}
          WHERE key = ?`,
      )
      .get(key) as unknown as ModuleRow | undefined;
    return row === undefined
      ? undefined
      : rowToModule(row, this.listFeaturedItems(key));
  }

  /**
   * Active modules whose scheduling window includes `atIso` (or has no
   * window), ordered by position. Used by the public homepage assembly.
   */
  listActive(atIso: string): HomepageModule[] {
    const rows = this.db
      .prepare(
        `SELECT id, key, kind, title_en, title_fa, subtitle_en, subtitle_fa,
                position, is_active, config, starts_at, ends_at,
                created_at, updated_at
           FROM ${HOMEPAGE_MODULES_TABLE}
          WHERE is_active = 1
            AND (starts_at IS NULL OR starts_at <= ?)
            AND (ends_at IS NULL OR ends_at >= ?)
          ORDER BY position ASC, id ASC`,
      )
      .all(atIso, atIso) as unknown as ModuleRow[];
    return rows.map((row) => rowToModule(row, this.listFeaturedItems(String(row.key))));
  }

  /** Lists featured overrides, optionally restricted to one module. */
  listFeaturedItems(moduleKey?: string): FeaturedItem[] {
    const rows =
      moduleKey === undefined
        ? (this.db
            .prepare(
              `SELECT module_key, entity_type, entity_ref, position
                 FROM ${HOMEPAGE_MODULE_ITEMS_TABLE}
                ORDER BY module_key ASC, position ASC, id ASC`,
            )
            .all() as unknown as ItemRow[])
        : (this.db
            .prepare(
              `SELECT module_key, entity_type, entity_ref, position
                 FROM ${HOMEPAGE_MODULE_ITEMS_TABLE}
                WHERE module_key = ?
                ORDER BY position ASC, id ASC`,
            )
            .all(moduleKey) as unknown as ItemRow[]);
    return rows.map(rowToItem);
  }

  /* ------------------------------ Writes --------------------------------- */

  /** Creates a new homepage module. Requires `homepage.write`. */
  create(actor: AdminActor, input: CreateHomepageModuleInput): HomepageModule {
    assertAdminPermission(actor, 'homepage.write');
    if (input === null || typeof input !== 'object') {
      throw new HomepageError('INVALID_KEY', 'Module input must be an object.');
    }
    if (typeof input.key !== 'string' || !MODULE_KEY_PATTERN.test(input.key)) {
      throw new HomepageError(
        'INVALID_KEY',
        'Module keys must start with a lowercase letter and contain only a-z, 0-9 or hyphen (max 80 characters).',
      );
    }
    if (!isKind(input.kind)) {
      throw new HomepageError(
        'INVALID_KIND',
        `Module kind must be one of: ${HOMEPAGE_MODULE_KINDS.join(', ')}.`,
      );
    }
    const titleEn = requireTitle(input.titleEn, 'titleEn');
    const titleFa = requireTitle(input.titleFa, 'titleFa');
    const subtitleEn = optionalSubtitle(input.subtitleEn, 'subtitleEn');
    const subtitleFa = optionalSubtitle(input.subtitleFa, 'subtitleFa');
    const config = input.config === undefined ? {} : requireConfig(input.config);
    const startsAt = optionalDate(input.startsAt, 'startsAt');
    const endsAt = optionalDate(input.endsAt, 'endsAt');
    if (startsAt !== null && endsAt !== null && Date.parse(endsAt) <= Date.parse(startsAt)) {
      throw new HomepageError('INVALID_DATE', 'endsAt must be after startsAt.');
    }
    const isActive = input.isActive === undefined ? true : input.isActive;
    if (typeof isActive !== 'boolean') {
      throw new HomepageError('INVALID_CONFIG', 'isActive must be a boolean.');
    }

    return withSavepoint(this.db, () => {
      if (this.get(input.key) !== undefined) {
        throw new HomepageError(
          'MODULE_EXISTS',
          `A homepage module with key "${input.key}" already exists.`,
        );
      }
      let position: number;
      if (input.position === undefined) {
        const row = this.db
          .prepare(
            `SELECT coalesce(max(position), 0) AS max_position FROM ${HOMEPAGE_MODULES_TABLE}`,
          )
          .get() as { max_position: number };
        position = Number(row.max_position) + 1;
      } else {
        position = requirePosition(input.position);
      }
      const timestamp = isoNow(this.now);
      this.db
        .prepare(
          `INSERT INTO ${HOMEPAGE_MODULES_TABLE}
             (key, kind, title_en, title_fa, subtitle_en, subtitle_fa,
              position, is_active, config, starts_at, ends_at,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.key,
          input.kind,
          titleEn,
          titleFa,
          subtitleEn,
          subtitleFa,
          position,
          isActive ? 1 : 0,
          JSON.stringify(config),
          startsAt,
          endsAt,
          timestamp,
          timestamp,
        );
      const saved = this.get(input.key);
      if (saved === undefined) {
        throw new HomepageError('MODULE_NOT_FOUND', 'Module was not stored.');
      }
      appendAuditLog(
        this.db,
        {
          actorId: actor.id,
          action: 'homepage.create',
          entityType: 'homepage_module',
          entityId: input.key,
          beforeState: null,
          afterState: saved,
          createdAt: timestamp,
        },
        this.now,
      );
      return saved;
    });
  }

  /** Updates mutable module fields. Requires `homepage.write`. */
  update(
    actor: AdminActor,
    key: string,
    patch: UpdateHomepageModuleInput,
  ): HomepageModule {
    assertAdminPermission(actor, 'homepage.write');
    if (patch === null || typeof patch !== 'object') {
      throw new HomepageError('INVALID_CONFIG', 'Module patch must be an object.');
    }

    return withSavepoint(this.db, () => {
      const existing = this.get(key);
      if (existing === undefined) {
        throw new HomepageError(
          'MODULE_NOT_FOUND',
          `Homepage module "${key}" does not exist.`,
        );
      }

      const kind = patch.kind === undefined ? existing.kind : patch.kind;
      if (!isKind(kind)) {
        throw new HomepageError(
          'INVALID_KIND',
          `Module kind must be one of: ${HOMEPAGE_MODULE_KINDS.join(', ')}.`,
        );
      }
      const titleEn =
        patch.titleEn === undefined
          ? existing.titleEn
          : requireTitle(patch.titleEn, 'titleEn');
      const titleFa =
        patch.titleFa === undefined
          ? existing.titleFa
          : requireTitle(patch.titleFa, 'titleFa');
      const subtitleEn =
        patch.subtitleEn === undefined
          ? existing.subtitleEn
          : optionalSubtitle(patch.subtitleEn, 'subtitleEn');
      const subtitleFa =
        patch.subtitleFa === undefined
          ? existing.subtitleFa
          : optionalSubtitle(patch.subtitleFa, 'subtitleFa');
      const position =
        patch.position === undefined
          ? existing.position
          : requirePosition(patch.position);
      const isActive =
        patch.isActive === undefined ? existing.isActive : patch.isActive;
      if (typeof isActive !== 'boolean') {
        throw new HomepageError('INVALID_CONFIG', 'isActive must be a boolean.');
      }
      const config =
        patch.config === undefined ? existing.config : requireConfig(patch.config);
      const startsAt =
        patch.startsAt === undefined
          ? existing.startsAt
          : optionalDate(patch.startsAt, 'startsAt');
      const endsAt =
        patch.endsAt === undefined
          ? existing.endsAt
          : optionalDate(patch.endsAt, 'endsAt');
      if (
        startsAt !== null &&
        endsAt !== null &&
        Date.parse(endsAt) <= Date.parse(startsAt)
      ) {
        throw new HomepageError('INVALID_DATE', 'endsAt must be after startsAt.');
      }

      const timestamp = isoNow(this.now);
      this.db
        .prepare(
          `UPDATE ${HOMEPAGE_MODULES_TABLE}
              SET kind = ?, title_en = ?, title_fa = ?, subtitle_en = ?,
                  subtitle_fa = ?, position = ?, is_active = ?, config = ?,
                  starts_at = ?, ends_at = ?, updated_at = ?
            WHERE key = ?`,
        )
        .run(
          kind,
          titleEn,
          titleFa,
          subtitleEn,
          subtitleFa,
          position,
          isActive ? 1 : 0,
          JSON.stringify(config),
          startsAt,
          endsAt,
          timestamp,
          key,
        );

      const saved = this.get(key);
      if (saved === undefined) {
        throw new HomepageError('MODULE_NOT_FOUND', 'Module was not stored.');
      }
      appendAuditLog(
        this.db,
        {
          actorId: actor.id,
          action: 'homepage.update',
          entityType: 'homepage_module',
          entityId: key,
          beforeState: existing,
          afterState: saved,
          createdAt: timestamp,
        },
        this.now,
      );
      return saved;
    });
  }

  /**
   * Reorders modules. `orderedKeys` lists the modules that must come first,
   * in the desired order; any module not named keeps its relative order after
   * them. Requires `homepage.write`.
   */
  reorder(actor: AdminActor, orderedKeys: readonly string[]): HomepageModule[] {
    assertAdminPermission(actor, 'homepage.write');
    if (!Array.isArray(orderedKeys) || orderedKeys.length === 0) {
      throw new HomepageError(
        'INVALID_REORDER',
        'orderedKeys must be a non-empty array of module keys.',
      );
    }
    if (
      orderedKeys.some((key) => typeof key !== 'string') ||
      new Set(orderedKeys).size !== orderedKeys.length
    ) {
      throw new HomepageError(
        'INVALID_REORDER',
        'orderedKeys must contain unique module key strings.',
      );
    }

    return withSavepoint(this.db, () => {
      const existing = this.list();
      const existingKeys = existing.map((module) => module.key);
      for (const key of orderedKeys) {
        if (!existingKeys.includes(key)) {
          throw new HomepageError(
            'INVALID_REORDER',
            `Unknown homepage module "${key}".`,
          );
        }
      }
      const finalOrder = [
        ...orderedKeys,
        ...existingKeys.filter((key) => !orderedKeys.includes(key)),
      ];
      const before = existing.map((module) => ({
        key: module.key,
        position: module.position,
      }));
      const timestamp = isoNow(this.now);
      const update = this.db.prepare(
        `UPDATE ${HOMEPAGE_MODULES_TABLE}
            SET position = ?, updated_at = ?
          WHERE key = ?`,
      );
      finalOrder.forEach((key, index) => {
        update.run(index + 1, timestamp, key);
      });
      appendAuditLog(
        this.db,
        {
          actorId: actor.id,
          action: 'homepage.reorder',
          entityType: 'homepage_module',
          entityId: 'order',
          beforeState: before,
          afterState: finalOrder.map((key, index) => ({
            key,
            position: index + 1,
          })),
          createdAt: timestamp,
        },
        this.now,
      );
      return this.list();
    });
  }

  /**
   * Replaces a module's ordered featured overrides. Pass an empty array to
   * clear the overrides and return the module to its computed defaults.
   */
  setFeaturedItems(
    actor: AdminActor,
    moduleKey: string,
    items: readonly FeaturedItemInput[],
  ): FeaturedItem[] {
    assertAdminPermission(actor, 'homepage.write');
    if (!Array.isArray(items)) {
      throw new HomepageError('INVALID_ITEMS', 'items must be an array.');
    }
    if (items.length > MAX_ITEMS_PER_MODULE) {
      throw new HomepageError(
        'INVALID_ITEMS',
        `A module may feature at most ${MAX_ITEMS_PER_MODULE} items.`,
      );
    }
    const normalized: { entityType: FeaturedEntityType; entityRef: string }[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (item === null || typeof item !== 'object') {
        throw new HomepageError(
          'INVALID_ITEMS',
          'Each featured item must be an object with entityType and entityRef.',
        );
      }
      if (!isEntityType(item.entityType)) {
        throw new HomepageError(
          'INVALID_ITEMS',
          `entityType must be one of: ${HOMEPAGE_FEATURED_ENTITY_TYPES.join(', ')}.`,
        );
      }
      if (
        typeof item.entityRef !== 'string' ||
        item.entityRef.trim() === '' ||
        item.entityRef.trim().length > 200
      ) {
        throw new HomepageError(
          'INVALID_ITEMS',
          'Each featured item needs a non-empty entityRef of at most 200 characters.',
        );
      }
      const entityRef = item.entityRef.trim();
      const dedupeKey = `${item.entityType}:${entityRef}`;
      if (seen.has(dedupeKey)) {
        throw new HomepageError(
          'INVALID_ITEMS',
          `Duplicate featured item ${dedupeKey}.`,
        );
      }
      seen.add(dedupeKey);
      normalized.push({ entityType: item.entityType, entityRef });
    }

    return withSavepoint(this.db, () => {
      const module = this.get(moduleKey);
      if (module === undefined) {
        throw new HomepageError(
          'MODULE_NOT_FOUND',
          `Homepage module "${moduleKey}" does not exist.`,
        );
      }
      const before = module.items;
      const timestamp = isoNow(this.now);
      this.db
        .prepare(
          `DELETE FROM ${HOMEPAGE_MODULE_ITEMS_TABLE} WHERE module_key = ?`,
        )
        .run(moduleKey);
      const insert = this.db.prepare(
        `INSERT INTO ${HOMEPAGE_MODULE_ITEMS_TABLE}
           (module_key, entity_type, entity_ref, position, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      normalized.forEach((item, index) => {
        insert.run(
          moduleKey,
          item.entityType,
          item.entityRef,
          index + 1,
          timestamp,
          timestamp,
        );
      });
      const after = this.listFeaturedItems(moduleKey);
      appendAuditLog(
        this.db,
        {
          actorId: actor.id,
          action: 'homepage.featured.update',
          entityType: 'homepage_module',
          entityId: moduleKey,
          beforeState: before,
          afterState: after,
          createdAt: timestamp,
        },
        this.now,
      );
      return after;
    });
  }
}
