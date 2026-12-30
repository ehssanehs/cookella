/**
 * Account preferences and consent service (PRD sections 15, 28 and 31).
 *
 * Framework-agnostic domain module: callers pass an open `node:sqlite`
 * handle, a user id and plain input objects. It owns reads and writes to the
 * `user_preferences` and `consents` tables declared by migration 0001 and
 * never opens its own connection.
 *
 * Guarantees
 * ----------
 *  - Saving preferences requires an explicit, affirmative privacy notice
 *    acceptance (`privacyNoticeAccepted === true`) unless an active privacy
 *    consent is already recorded for the user. A missing or false
 *    acceptance raises a typed `ConsentRequiredError` whose `field` is
 *    `privacyNoticeAccepted` (never the generic `consent`), so forms can
 *    attach the error to the exact checkbox that must be ticked.
 *  - Marketing consent is opt-in only: it is never inferred from a general
 *    privacy acceptance and every grant/revocation is recorded in
 *    `consents` with a policy version.
 *  - Every failure is a typed `PreferencesError` with a machine-readable
 *    `code`, HTTP `status` and offending `field` when applicable.
 *  - Sensitive preference arrays and notification flags are validated,
 *    normalized and stored as JSON; unknown/extra values are rejected rather
 *    than silently coerced.
 */
import type { DatabaseSync } from 'node:sqlite';

/* -------------------------------------------------------------------------- */
/* Constants and enumerations                                                 */
/* -------------------------------------------------------------------------- */

export const PREFERRED_LANGUAGES = ['en', 'fa'] as const;
export type PreferredLanguage = (typeof PREFERRED_LANGUAGES)[number];

export const MEASUREMENT_UNITS = ['metric', 'imperial'] as const;
export type MeasurementUnit = (typeof MEASUREMENT_UNITS)[number];

export const SKILL_LEVELS = ['beginner', 'intermediate', 'advanced'] as const;
export type SkillLevel = (typeof SKILL_LEVELS)[number];

export const CONSENT_KINDS = [
  'terms',
  'privacy',
  'marketing',
  'analytics',
  'cookies',
] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

/** Field name attached to the typed error when privacy consent is missing. */
export const PRIVACY_NOTICE_FIELD = 'privacyNoticeAccepted' as const;

/** Default policy version stamped on consent records. */
export const DEFAULT_POLICY_VERSION = '1';

export const PREFERENCES_TABLE = 'user_preferences';
export const CONSENTS_TABLE = 'consents';

export const MAX_LIST_ITEMS = 50;
export const MAX_LIST_ITEM_LENGTH = 80;
export const MAX_DURATION_MINUTES = 24 * 60;
export const MAX_NOTIFICATION_KEYS = 30;
export const MAX_NOTIFICATION_KEY_LENGTH = 64;
export const MAX_POLICY_VERSION_LENGTH = 32;

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type PreferencesErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'CONSENT_REQUIRED';

export const PREFERENCES_ERROR_STATUS: Readonly<Record<PreferencesErrorCode, number>> =
  Object.freeze({
    VALIDATION_ERROR: 400,
    NOT_FOUND: 404,
    CONSENT_REQUIRED: 400,
  });

export interface PreferencesErrorOptions {
  readonly field?: string | null;
  readonly cause?: unknown;
}

/** Typed error raised by every operation in this module. */
export class PreferencesError extends Error {
  readonly code: PreferencesErrorCode;
  readonly status: number;
  readonly field: string | null;

  constructor(
    code: PreferencesErrorCode,
    message: string,
    options: PreferencesErrorOptions = {},
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = 'PreferencesError';
    this.code = code;
    this.status = PREFERENCES_ERROR_STATUS[code];
    this.field = options.field ?? null;
  }
}

export function isPreferencesError(value: unknown): value is PreferencesError {
  return value instanceof PreferencesError;
}

/**
 * Raised when preferences are saved without an affirmative privacy notice
 * acceptance and without an active recorded privacy consent. `field` always
 * identifies the checkbox the caller must correct.
 */
export class ConsentRequiredError extends PreferencesError {
  readonly consentKind = 'privacy' as const;

  constructor(
    field: string = PRIVACY_NOTICE_FIELD,
    message = 'Privacy notice acceptance is required before saving preferences.',
  ) {
    super('CONSENT_REQUIRED', message, { field });
    this.name = 'ConsentRequiredError';
  }
}

export function isConsentRequiredError(value: unknown): value is ConsentRequiredError {
  return value instanceof ConsentRequiredError;
}

/* -------------------------------------------------------------------------- */
/* Public record types                                                        */
/* -------------------------------------------------------------------------- */

export interface NotificationPreferences {
  readonly [key: string]: boolean;
}

export interface UserPreferences {
  readonly userId: number;
  readonly preferredLanguage: PreferredLanguage;
  readonly measurementUnits: MeasurementUnit;
  readonly dietaryPreferences: readonly string[];
  readonly allergensExcluded: readonly string[];
  readonly skillLevel: SkillLevel;
  readonly favouriteCuisines: readonly string[];
  readonly preferredDurationMinutes: number | null;
  readonly notificationPreferences: NotificationPreferences;
  readonly marketingConsent: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ConsentRecord {
  readonly id: number;
  readonly userId: number;
  readonly kind: ConsentKind;
  readonly granted: boolean;
  readonly policyVersion: string;
  readonly grantedAt: string;
  readonly revokedAt: string | null;
}

export interface PreferencesSnapshot {
  readonly preferences: UserPreferences;
  readonly activeConsents: readonly ConsentRecord[];
  readonly consentHistory: readonly ConsentRecord[];
}

export interface UpdatePreferencesInput {
  readonly preferredLanguage?: unknown;
  readonly measurementUnits?: unknown;
  readonly dietaryPreferences?: unknown;
  readonly allergensExcluded?: unknown;
  readonly skillLevel?: unknown;
  readonly favouriteCuisines?: unknown;
  readonly preferredDurationMinutes?: unknown;
  readonly notificationPreferences?: unknown;
  readonly marketingConsent?: unknown;
  readonly privacyNoticeAccepted?: unknown;
  readonly policyVersion?: unknown;
}

export interface UpdatePreferencesOptions {
  /** Injectable clock for deterministic tests. */
  readonly now?: Date | string | number;
}

export interface RecordConsentInput {
  readonly kind?: unknown;
  readonly granted?: unknown;
  readonly policyVersion?: unknown;
  readonly now?: Date | string | number;
}

export interface RecordConsentResult {
  readonly changed: boolean;
  readonly consent: ConsentRecord | null;
  readonly activeConsents: readonly ConsentRecord[];
}

/* -------------------------------------------------------------------------- */
/* Internal row shapes and helpers                                            */
/* -------------------------------------------------------------------------- */

interface PreferencesRow {
  user_id: number;
  preferred_language: string;
  measurement_units: string;
  dietary_preferences: string;
  allergens_excluded: string;
  skill_level: string;
  favourite_cuisines: string;
  preferred_duration_minutes: number | null;
  notification_preferences: string;
  marketing_consent: number;
  created_at: string;
  updated_at: string;
}

interface ConsentRow {
  id: number;
  user_id: number;
  kind: string;
  granted: number;
  policy_version: string;
  granted_at: string;
  revoked_at: string | null;
}

function assertDatabase(db: DatabaseSync): void {
  if (db === null || typeof db !== 'object' || typeof db.prepare !== 'function') {
    throw new PreferencesError(
      'VALIDATION_ERROR',
      'A database connection is required.',
      { field: 'db' },
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeNow(value: Date | string | number | undefined): string {
  if (value === undefined) return new Date().toISOString();
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new PreferencesError('VALIDATION_ERROR', 'Invalid timestamp.', {
      field: 'now',
    });
  }
  return date.toISOString();
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function parseNotificationObject(raw: unknown): NotificationPreferences {
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return {};
    const result: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') result[key] = value;
    }
    return Object.freeze(result);
  } catch {
    return {};
  }
}

function mapPreferencesRow(row: PreferencesRow): UserPreferences {
  return Object.freeze({
    userId: Number(row.user_id),
    preferredLanguage: row.preferred_language as PreferredLanguage,
    measurementUnits: row.measurement_units as MeasurementUnit,
    dietaryPreferences: Object.freeze(parseStringArray(row.dietary_preferences)),
    allergensExcluded: Object.freeze(parseStringArray(row.allergens_excluded)),
    skillLevel: row.skill_level as SkillLevel,
    favouriteCuisines: Object.freeze(parseStringArray(row.favourite_cuisines)),
    preferredDurationMinutes:
      row.preferred_duration_minutes === null
        ? null
        : Number(row.preferred_duration_minutes),
    notificationPreferences: parseNotificationObject(row.notification_preferences),
    marketingConsent: Number(row.marketing_consent) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });
}

function mapConsentRow(row: ConsentRow): ConsentRecord {
  return Object.freeze({
    id: Number(row.id),
    userId: Number(row.user_id),
    kind: row.kind as ConsentKind,
    granted: Number(row.granted) === 1,
    policyVersion: String(row.policy_version),
    grantedAt: String(row.granted_at),
    revokedAt: row.revoked_at === null ? null : String(row.revoked_at),
  });
}

function requireUser(db: DatabaseSync, userId: unknown): number {
  if (typeof userId !== 'number' || !Number.isInteger(userId) || userId <= 0) {
    throw new PreferencesError('VALIDATION_ERROR', 'A valid user id is required.', {
      field: 'userId',
    });
  }
  const row = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
  if (row === undefined) {
    throw new PreferencesError('NOT_FOUND', 'User not found.', {
      field: 'userId',
    });
  }
  return userId;
}

function ensurePreferencesRow(db: DatabaseSync, userId: number, now: string): void {
  const user = db
    .prepare('SELECT preferred_language FROM users WHERE id = ?')
    .get(userId) as { preferred_language: string } | undefined;
  const language =
    user !== undefined && (user.preferred_language === 'fa' || user.preferred_language === 'en')
      ? user.preferred_language
      : 'en';
  db.prepare(
    `INSERT OR IGNORE INTO ${PREFERENCES_TABLE}
       (user_id, preferred_language, created_at, updated_at)
     VALUES (?, ?, ?, ?)`,
  ).run(userId, language, now, now);
}

function listConsentRows(db: DatabaseSync, userId: number): ConsentRow[] {
  return db
    .prepare(
      `SELECT id, user_id, kind, granted, policy_version, granted_at, revoked_at
         FROM ${CONSENTS_TABLE}
        WHERE user_id = ?
        ORDER BY id ASC`,
    )
    .all(userId) as unknown as ConsentRow[];
}

function findActiveConsent(
  db: DatabaseSync,
  userId: number,
  kind: ConsentKind,
): ConsentRow | undefined {
  return db
    .prepare(
      `SELECT id, user_id, kind, granted, policy_version, granted_at, revoked_at
         FROM ${CONSENTS_TABLE}
        WHERE user_id = ? AND kind = ? AND granted = 1 AND revoked_at IS NULL
        ORDER BY id DESC
        LIMIT 1`,
    )
    .get(userId, kind) as unknown as ConsentRow | undefined;
}

function insertConsent(
  db: DatabaseSync,
  userId: number,
  kind: ConsentKind,
  granted: boolean,
  policyVersion: string,
  now: string,
): ConsentRecord {
  const result = db
    .prepare(
      `INSERT INTO ${CONSENTS_TABLE}
         (user_id, kind, granted, policy_version, granted_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(userId, kind, granted ? 1 : 0, policyVersion, now, granted ? null : now);
  const row = db
    .prepare(
      `SELECT id, user_id, kind, granted, policy_version, granted_at, revoked_at
         FROM ${CONSENTS_TABLE}
        WHERE id = ?`,
    )
    .get(Number(result.lastInsertRowid)) as unknown as ConsentRow;
  return mapConsentRow(row);
}

function revokeActiveConsents(
  db: DatabaseSync,
  userId: number,
  kind: ConsentKind,
  now: string,
): number {
  const result = db
    .prepare(
      `UPDATE ${CONSENTS_TABLE}
          SET revoked_at = ?
        WHERE user_id = ? AND kind = ? AND granted = 1 AND revoked_at IS NULL`,
    )
    .run(now, userId, kind);
  return Number(result.changes ?? 0);
}

function grantConsent(
  db: DatabaseSync,
  userId: number,
  kind: ConsentKind,
  policyVersion: string,
  now: string,
): ConsentRecord {
  revokeActiveConsents(db, userId, kind, now);
  return insertConsent(db, userId, kind, true, policyVersion, now);
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

function parseListField(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new PreferencesError('VALIDATION_ERROR', `${field} must be an array.`, {
      field,
    });
  }
  if (value.length > MAX_LIST_ITEMS) {
    throw new PreferencesError('VALIDATION_ERROR', `${field} has too many items.`, {
      field,
    });
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new PreferencesError('VALIDATION_ERROR', `${field} items must be strings.`, {
        field,
      });
    }
    const trimmed = item.trim();
    if (trimmed === '') continue;
    if (trimmed.length > MAX_LIST_ITEM_LENGTH) {
      throw new PreferencesError('VALIDATION_ERROR', `${field} item is too long.`, {
        field,
      });
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function parseNotificationPreferences(value: unknown): NotificationPreferences {
  if (!isPlainObject(value)) {
    throw new PreferencesError(
      'VALIDATION_ERROR',
      'notificationPreferences must be an object of booleans.',
      { field: 'notificationPreferences' },
    );
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_NOTIFICATION_KEYS) {
    throw new PreferencesError(
      'VALIDATION_ERROR',
      'notificationPreferences has too many keys.',
      { field: 'notificationPreferences' },
    );
  }
  const result: Record<string, boolean> = {};
  for (const [key, flag] of entries) {
    if (
      key.length === 0 ||
      key.length > MAX_NOTIFICATION_KEY_LENGTH ||
      !/^[A-Za-z][A-Za-z0-9_.-]*$/.test(key)
    ) {
      throw new PreferencesError(
        'VALIDATION_ERROR',
        'notificationPreferences key is invalid.',
        { field: 'notificationPreferences' },
      );
    }
    if (typeof flag !== 'boolean') {
      throw new PreferencesError(
        'VALIDATION_ERROR',
        'notificationPreferences values must be booleans.',
        { field: 'notificationPreferences' },
      );
    }
    result[key] = flag;
  }
  return result;
}

function parsePolicyVersion(value: unknown): string {
  if (value === undefined) return DEFAULT_POLICY_VERSION;
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.trim().length > MAX_POLICY_VERSION_LENGTH
  ) {
    throw new PreferencesError('VALIDATION_ERROR', 'Invalid policy version.', {
      field: 'policyVersion',
    });
  }
  return value.trim();
}

interface ValidatedUpdates {
  preferredLanguage?: PreferredLanguage;
  measurementUnits?: MeasurementUnit;
  dietaryPreferences?: string[];
  allergensExcluded?: string[];
  skillLevel?: SkillLevel;
  favouriteCuisines?: string[];
  preferredDurationMinutes?: number | null;
  notificationPreferences?: NotificationPreferences;
  marketingConsent?: boolean;
  privacyNoticeAccepted?: boolean;
  policyVersion: string;
}

function validateUpdates(input: unknown): ValidatedUpdates {
  if (!isPlainObject(input)) {
    throw new PreferencesError('VALIDATION_ERROR', 'Preferences payload must be an object.', {
      field: 'preferences',
    });
  }
  const updates: ValidatedUpdates = {
    policyVersion: parsePolicyVersion(input.policyVersion),
  };

  if (input.preferredLanguage !== undefined) {
    if (
      typeof input.preferredLanguage !== 'string' ||
      !(PREFERRED_LANGUAGES as readonly string[]).includes(input.preferredLanguage)
    ) {
      throw new PreferencesError('VALIDATION_ERROR', 'Unsupported preferred language.', {
        field: 'preferredLanguage',
      });
    }
    updates.preferredLanguage = input.preferredLanguage as PreferredLanguage;
  }

  if (input.measurementUnits !== undefined) {
    if (
      typeof input.measurementUnits !== 'string' ||
      !(MEASUREMENT_UNITS as readonly string[]).includes(input.measurementUnits)
    ) {
      throw new PreferencesError('VALIDATION_ERROR', 'Unsupported measurement system.', {
        field: 'measurementUnits',
      });
    }
    updates.measurementUnits = input.measurementUnits as MeasurementUnit;
  }

  if (input.dietaryPreferences !== undefined) {
    updates.dietaryPreferences = parseListField(
      input.dietaryPreferences,
      'dietaryPreferences',
    );
  }

  if (input.allergensExcluded !== undefined) {
    updates.allergensExcluded = parseListField(
      input.allergensExcluded,
      'allergensExcluded',
    );
  }

  if (input.skillLevel !== undefined) {
    if (
      typeof input.skillLevel !== 'string' ||
      !(SKILL_LEVELS as readonly string[]).includes(input.skillLevel)
    ) {
      throw new PreferencesError('VALIDATION_ERROR', 'Unsupported skill level.', {
        field: 'skillLevel',
      });
    }
    updates.skillLevel = input.skillLevel as SkillLevel;
  }

  if (input.favouriteCuisines !== undefined) {
    updates.favouriteCuisines = parseListField(
      input.favouriteCuisines,
      'favouriteCuisines',
    );
  }

  if (input.preferredDurationMinutes !== undefined) {
    if (input.preferredDurationMinutes === null) {
      updates.preferredDurationMinutes = null;
    } else {
      const duration = input.preferredDurationMinutes;
      if (
        typeof duration !== 'number' ||
        !Number.isInteger(duration) ||
        duration <= 0 ||
        duration > MAX_DURATION_MINUTES
      ) {
        throw new PreferencesError(
          'VALIDATION_ERROR',
          'preferredDurationMinutes must be a positive whole number of minutes.',
          { field: 'preferredDurationMinutes' },
        );
      }
      updates.preferredDurationMinutes = duration;
    }
  }

  if (input.notificationPreferences !== undefined) {
    updates.notificationPreferences = parseNotificationPreferences(
      input.notificationPreferences,
    );
  }

  if (input.marketingConsent !== undefined) {
    if (typeof input.marketingConsent !== 'boolean') {
      throw new PreferencesError(
        'VALIDATION_ERROR',
        'marketingConsent must be a boolean.',
        { field: 'marketingConsent' },
      );
    }
    updates.marketingConsent = input.marketingConsent;
  }

  if (input.privacyNoticeAccepted !== undefined) {
    if (typeof input.privacyNoticeAccepted !== 'boolean') {
      throw new PreferencesError(
        'VALIDATION_ERROR',
        'privacyNoticeAccepted must be a boolean.',
        { field: PRIVACY_NOTICE_FIELD },
      );
    }
    updates.privacyNoticeAccepted = input.privacyNoticeAccepted;
  }

  return updates;
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

/** Returns the current preferences and consent snapshot for a user. */
export function getPreferences(
  db: DatabaseSync,
  userId: unknown,
  options: UpdatePreferencesOptions = {},
): PreferencesSnapshot {
  assertDatabase(db);
  const resolvedUserId = requireUser(db, userId);
  const now = normalizeNow(options.now);
  ensurePreferencesRow(db, resolvedUserId, now);

  const row = db
    .prepare(
      `SELECT user_id, preferred_language, measurement_units, dietary_preferences,
              allergens_excluded, skill_level, favourite_cuisines,
              preferred_duration_minutes, notification_preferences,
              marketing_consent, created_at, updated_at
         FROM ${PREFERENCES_TABLE}
        WHERE user_id = ?`,
    )
    .get(resolvedUserId) as unknown as PreferencesRow;

  const history = listConsentRows(db, resolvedUserId).map(mapConsentRow);
  const activeConsents = history.filter(
    (record) => record.granted && record.revokedAt === null,
  );
  return Object.freeze({
    preferences: mapPreferencesRow(row),
    activeConsents: Object.freeze(activeConsents),
    consentHistory: Object.freeze(history),
  });
}

/**
 * Validates and saves a partial preferences update.
 *
 * Requires `privacyNoticeAccepted === true` on the first save (or any save
 * after privacy consent was revoked); otherwise throws `ConsentRequiredError`
 * with `field === 'privacyNoticeAccepted'`.
 */
export function updatePreferences(
  db: DatabaseSync,
  userId: unknown,
  input: UpdatePreferencesInput | unknown,
  options: UpdatePreferencesOptions = {},
): PreferencesSnapshot {
  assertDatabase(db);
  const resolvedUserId = requireUser(db, userId);
  const updates = validateUpdates(input);
  const now = normalizeNow(options.now);

  const payload = input as UpdatePreferencesInput;
  const accepted = payload.privacyNoticeAccepted;
  const activePrivacy = findActiveConsent(db, resolvedUserId, 'privacy');

  if (accepted === false) {
    if (activePrivacy !== undefined) {
      db.exec('BEGIN IMMEDIATE');
      try {
        revokeActiveConsents(db, resolvedUserId, 'privacy', now);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    throw new ConsentRequiredError();
  }

  if (accepted !== true && activePrivacy === undefined) {
    throw new ConsentRequiredError();
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    ensurePreferencesRow(db, resolvedUserId, now);

    const fields: string[] = [];
    const values: Array<string | number | null> = [];

    if (updates.preferredLanguage !== undefined) {
      fields.push('preferred_language = ?');
      values.push(updates.preferredLanguage);
    }
    if (updates.measurementUnits !== undefined) {
      fields.push('measurement_units = ?');
      values.push(updates.measurementUnits);
    }
    if (updates.dietaryPreferences !== undefined) {
      fields.push('dietary_preferences = ?');
      values.push(JSON.stringify(updates.dietaryPreferences));
    }
    if (updates.allergensExcluded !== undefined) {
      fields.push('allergens_excluded = ?');
      values.push(JSON.stringify(updates.allergensExcluded));
    }
    if (updates.skillLevel !== undefined) {
      fields.push('skill_level = ?');
      values.push(updates.skillLevel);
    }
    if (updates.favouriteCuisines !== undefined) {
      fields.push('favourite_cuisines = ?');
      values.push(JSON.stringify(updates.favouriteCuisines));
    }
    if (updates.preferredDurationMinutes !== undefined) {
      fields.push('preferred_duration_minutes = ?');
      values.push(updates.preferredDurationMinutes);
    }
    if (updates.notificationPreferences !== undefined) {
      fields.push('notification_preferences = ?');
      values.push(JSON.stringify(updates.notificationPreferences));
    }
    if (updates.marketingConsent !== undefined) {
      fields.push('marketing_consent = ?');
      values.push(updates.marketingConsent ? 1 : 0);
    }

    fields.push('updated_at = ?');
    values.push(now);

    db.prepare(
      `UPDATE ${PREFERENCES_TABLE}
          SET ${fields.join(', ')}
        WHERE user_id = ?`,
    ).run(...values, resolvedUserId);

    if (accepted === true) {
      const policyVersion = updates.policyVersion;
      if (
        activePrivacy === undefined ||
        String(activePrivacy.policy_version) !== policyVersion
      ) {
        grantConsent(db, resolvedUserId, 'privacy', policyVersion, now);
      }
    }

    if (updates.marketingConsent === true) {
      grantConsent(db, resolvedUserId, 'marketing', updates.policyVersion, now);
    } else if (updates.marketingConsent === false) {
      revokeActiveConsents(db, resolvedUserId, 'marketing', now);
      // Ensure the consent history records the explicit opt-out even when no
      // active marketing consent existed before.
      if (
        db
          .prepare(
            `SELECT id FROM ${CONSENTS_TABLE}
              WHERE user_id = ? AND kind = 'marketing' AND granted = 0 AND policy_version = ?`,
          )
          .get(resolvedUserId, updates.policyVersion) === undefined
      ) {
        insertConsent(
          db,
          resolvedUserId,
          'marketing',
          false,
          updates.policyVersion,
          now,
        );
      }
    }

    // Keep the account's preferred language in sync for login/redirect flows.
    if (updates.preferredLanguage !== undefined) {
      db.prepare('UPDATE users SET preferred_language = ?, updated_at = ? WHERE id = ?').run(
        updates.preferredLanguage,
        now,
        resolvedUserId,
      );
    }

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return getPreferences(db, resolvedUserId, { now });
}

/** Records a grant or revocation for one consent kind. */
export function recordConsent(
  db: DatabaseSync,
  userId: unknown,
  input: RecordConsentInput | unknown,
): RecordConsentResult {
  assertDatabase(db);
  const resolvedUserId = requireUser(db, userId);
  if (!isPlainObject(input)) {
    throw new PreferencesError('VALIDATION_ERROR', 'Consent payload must be an object.', {
      field: 'consent',
    });
  }
  const kind = input.kind;
  if (typeof kind !== 'string' || !(CONSENT_KINDS as readonly string[]).includes(kind)) {
    throw new PreferencesError('VALIDATION_ERROR', 'Unsupported consent kind.', {
      field: 'kind',
    });
  }
  if (typeof input.granted !== 'boolean') {
    throw new PreferencesError('VALIDATION_ERROR', 'granted must be a boolean.', {
      field: 'granted',
    });
  }
  const policyVersion = parsePolicyVersion(input.policyVersion);
  const now = normalizeNow(input.now as Date | string | number | undefined);

  db.exec('BEGIN IMMEDIATE');
  try {
    ensurePreferencesRow(db, resolvedUserId, now);
    const existing = findActiveConsent(db, resolvedUserId, kind as ConsentKind);
    let consent: ConsentRecord | null = null;
    let changed = false;

    if (input.granted === true) {
      if (
        existing === undefined ||
        String(existing.policy_version) !== policyVersion
      ) {
        consent = grantConsent(
          db,
          resolvedUserId,
          kind as ConsentKind,
          policyVersion,
          now,
        );
        changed = true;
      } else {
        consent = mapConsentRow(existing);
      }
    } else {
      changed = revokeActiveConsents(db, resolvedUserId, kind as ConsentKind, now) > 0;
      const latest = db
        .prepare(
          `SELECT id, user_id, kind, granted, policy_version, granted_at, revoked_at
             FROM ${CONSENTS_TABLE}
            WHERE user_id = ? AND kind = ?
            ORDER BY id DESC
            LIMIT 1`,
        )
        .get(resolvedUserId, kind) as unknown as ConsentRow | undefined;
      consent = latest === undefined ? null : mapConsentRow(latest);
    }

    if (kind === 'marketing' || kind === 'privacy') {
      // The preferences flags mirror the active consent state for these kinds.
      const active = findActiveConsent(db, resolvedUserId, kind as ConsentKind);
      if (kind === 'marketing') {
        db.prepare(
          `UPDATE ${PREFERENCES_TABLE}
              SET marketing_consent = ?, updated_at = ?
            WHERE user_id = ?`,
        ).run(active === undefined ? 0 : 1, now, resolvedUserId);
      }
    }

    db.exec('COMMIT');
    const activeConsents = listConsentRows(db, resolvedUserId)
      .map(mapConsentRow)
      .filter((record) => record.granted && record.revokedAt === null);
    return {
      changed,
      consent,
      activeConsents: Object.freeze(activeConsents),
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Returns the full consent history for a user, oldest first. */
export function listConsents(db: DatabaseSync, userId: unknown): ConsentRecord[] {
  assertDatabase(db);
  const resolvedUserId = requireUser(db, userId);
  return listConsentRows(db, resolvedUserId).map(mapConsentRow);
}

/** Returns whether an unrevoked grant exists for `kind`. */
export function hasActiveConsent(
  db: DatabaseSync,
  userId: unknown,
  kind: unknown,
): boolean {
  assertDatabase(db);
  const resolvedUserId = requireUser(db, userId);
  if (typeof kind !== 'string' || !(CONSENT_KINDS as readonly string[]).includes(kind)) {
    throw new PreferencesError('VALIDATION_ERROR', 'Unsupported consent kind.', {
      field: 'kind',
    });
  }
  return findActiveConsent(db, resolvedUserId, kind as ConsentKind) !== undefined;
}
