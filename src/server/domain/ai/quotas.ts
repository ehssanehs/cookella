/**
 * AI quotas, tier restrictions, availability flags and cost aggregation
 * (PRD sections 6-12, 14, 23, 32).
 *
 * Every AI cooking-tool invocation is governed by this module before a
 * provider is called:
 *
 *  - per-feature, per-period quotas for the free and premium tiers
 *    (`day`, `week`, `month` or `total`), stored as counters keyed by the
 *    UTC period boundary so an elapsed period starts a fresh counter
 *    automatically on the next invocation;
 *  - premium-only features are blocked for free accounts and guests with an
 *    entitlement error (`AI_PREMIUM_FEATURE_REQUIRED`) carrying an upgrade
 *    prompt;
 *  - exhaustion returns `AI_QUOTA_EXHAUSTED` with the limit, usage, reset
 *    time and a localized upgrade prompt rather than a generic failure;
 *  - admin-controlled availability switches (global master switch, global
 *    per-feature switches, per-tier master switches and per-tier per-feature
 *    switches) are read from `config` on every call, so disabling a feature
 *    takes effect on the very next invocation without a restart;
 *  - estimated cost is recorded in an append-only ledger and aggregated per
 *    user, per feature and per period with exact integer micros.
 *
 * Quota limits, periods and tier availability are resolved from stored plan
 * entitlements plus live `config` overrides; the caller only supplies the
 * authenticated user id and never a tier, limit or feature state.
 */
import type { DatabaseSync } from 'node:sqlite';

import type { LocaleCode } from '../../i18n/locale.ts';
import { EntitlementError, isEntitlementError } from '../billing/errors.ts';
import {
  EntitlementService,
  type EntitlementSnapshot,
} from '../billing/entitlements.ts';
import { BillingRepository, type PlanTier } from '../../repositories/billing.repository.ts';
import type { AiJobFeature } from './jobs.ts';

/* -------------------------------------------------------------------------- */
/* Public constants and types                                                 */
/* -------------------------------------------------------------------------- */

/** Canonical AI features governed by quotas (matches `ai_jobs.type`). */
export const AI_QUOTA_FEATURES = [
  'assistant',
  'recipe_generation',
  'substitution',
  'meal_plan',
  'image_recognition',
] as const;

export type AiQuotaFeature = (typeof AI_QUOTA_FEATURES)[number];

/** Accepted aliases, including the entitlement feature names. */
export const AI_FEATURE_ALIASES: Readonly<Record<string, AiQuotaFeature>> = Object.freeze({
  assistant: 'assistant',
  ai_assistant: 'assistant',
  recipe_generation: 'recipe_generation',
  substitution: 'substitution',
  ingredient_substitution: 'substitution',
  meal_plan: 'meal_plan',
  meal_planning: 'meal_plan',
  image_recognition: 'image_recognition',
});

/** Quota period kinds. `total` never resets. */
export const QUOTA_PERIODS = ['day', 'week', 'month', 'total'] as const;

export type QuotaPeriod = (typeof QUOTA_PERIODS)[number];

export type QuotaReason =
  | 'allowed'
  | 'global_disabled'
  | 'feature_disabled'
  | 'tier_disabled'
  | 'tier_feature_disabled'
  | 'premium_required'
  | 'not_entitled'
  | 'quota_exhausted';

export type AiQuotaErrorCode =
  | 'AI_QUOTA_EXHAUSTED'
  | 'AI_PREMIUM_FEATURE_REQUIRED'
  | 'AI_FEATURE_DISABLED'
  | 'AI_NOT_ENTITLED'
  | 'AI_INVALID_FEATURE'
  | 'AI_INVALID_INPUT';

/** Entitlement feature name for each canonical AI feature. */
export const ENTITLEMENT_FEATURES: Readonly<Record<AiQuotaFeature, string>> = Object.freeze({
  assistant: 'ai_assistant',
  recipe_generation: 'recipe_generation',
  substitution: 'ingredient_substitution',
  meal_plan: 'meal_planning',
  image_recognition: 'image_recognition',
});

/** Global per-feature availability config keys (seeded defaults). */
export const FEATURE_CONFIG_KEYS: Readonly<Record<AiQuotaFeature, string>> = Object.freeze({
  assistant: 'ai_assistant_enabled',
  recipe_generation: 'ai_recipe_generation_enabled',
  substitution: 'ai_substitution_enabled',
  meal_plan: 'ai_meal_planning_enabled',
  image_recognition: 'ai_image_recognition_enabled',
});

/** Config key suffixes used for per-tier feature flags and overrides. */
const FEATURE_CONFIG_SUFFIXES: Readonly<Record<AiQuotaFeature, readonly string[]>> = Object.freeze({
  assistant: ['assistant'],
  recipe_generation: ['recipe_generation'],
  substitution: ['substitution'],
  meal_plan: ['meal_planning', 'meal_plan'],
  image_recognition: ['image_recognition'],
});

/** Master global switch for every AI tool. */
export const AI_MASTER_CONFIG_KEY = 'ai_enabled';

/** Default quota period when no config or option overrides it. */
export const DEFAULT_QUOTA_PERIOD: QuotaPeriod = 'day';

/** Config key holding the default quota period. */
export const QUOTA_PERIOD_CONFIG_KEY = 'ai_quota_period';

/** Config key listing features that are premium-only regardless of plan rows. */
export const PREMIUM_ONLY_CONFIG_KEY = 'ai_premium_only_features';

export interface FeatureQuotaRule {
  readonly enabled: boolean;
  /** Maximum requests per period; `null` means uncapped. */
  readonly limit: number | null;
}

export interface FeatureTierDefaults {
  readonly free: FeatureQuotaRule;
  readonly premium: FeatureQuotaRule;
}

/**
 * Built-in fallback quotas, used when the database carries no entitlement
 * rows for a feature. They mirror the seeded free/premium plans.
 */
export const DEFAULT_FEATURE_QUOTAS: Readonly<Record<AiQuotaFeature, FeatureTierDefaults>> =
  Object.freeze({
    assistant: { free: { enabled: true, limit: 5 }, premium: { enabled: true, limit: 100 } },
    recipe_generation: { free: { enabled: false, limit: 0 }, premium: { enabled: true, limit: 30 } },
    substitution: { free: { enabled: true, limit: 3 }, premium: { enabled: true, limit: 50 } },
    meal_plan: { free: { enabled: false, limit: 0 }, premium: { enabled: true, limit: 20 } },
    image_recognition: { free: { enabled: false, limit: 0 }, premium: { enabled: true, limit: 20 } },
  });

export interface QuotaCheckOptions {
  /** Evaluation time; defaults to the service clock. */
  readonly at?: Date;
  /** Locale for the upgrade prompt / error message. */
  readonly locale?: LocaleCode;
  /** Override the quota period (mainly for tests/administration). */
  readonly period?: QuotaPeriod;
}

export interface QuotaDecision {
  readonly allowed: boolean;
  readonly feature: AiQuotaFeature;
  readonly tier: PlanTier;
  readonly planCode: string;
  readonly reason: QuotaReason;
  /** Present only when the operation is denied. */
  readonly errorCode: AiQuotaErrorCode | null;
  readonly limit: number | null;
  readonly used: number;
  readonly remaining: number | null;
  readonly period: QuotaPeriod;
  readonly periodStart: string;
  readonly periodEnd: string | null;
  /** ISO timestamp when the counter resets; null for `total`. */
  readonly resetsAt: string | null;
  /** Localized prompt shown when denied; null when allowed. */
  readonly upgradePrompt: string | null;
  readonly upgradePromptFa: string | null;
}

/** Receipt returned after one quota unit has been consumed. */
export interface QuotaConsumption {
  readonly feature: AiQuotaFeature;
  readonly tier: PlanTier;
  readonly planCode: string;
  readonly limit: number | null;
  readonly used: number;
  readonly remaining: number | null;
  readonly uncapped: boolean;
  readonly period: QuotaPeriod;
  readonly periodStart: string;
  readonly periodEnd: string | null;
  readonly resetsAt: string | null;
  readonly consumedAt: string;
}

export interface UsageRecordInput {
  readonly userId?: number | null;
  readonly feature: AiQuotaFeature | string;
  readonly costMicros?: number;
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  /** Optional originating `ai_jobs` row. Recorded once per job. */
  readonly jobId?: number | null;
  readonly at?: Date;
  /** When false the quota counter is not incremented (cost-only record). */
  readonly countQuota?: boolean;
}

export interface UsageEvent {
  readonly id: number;
  readonly userId: number | null;
  readonly feature: AiQuotaFeature;
  readonly tier: PlanTier | 'guest';
  readonly costMicros: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly jobId: number | null;
  readonly period: QuotaPeriod;
  readonly periodStart: string;
  readonly createdAt: string;
}

export interface CostBucket {
  readonly costMicros: number;
  readonly invocations: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
}

export interface UserCostBucket extends CostBucket {
  readonly userId: number | null;
}

export interface FeatureCostBucket extends CostBucket {
  readonly feature: AiQuotaFeature;
}

export interface PeriodCostBucket extends CostBucket {
  readonly period: QuotaPeriod;
  readonly periodStart: string;
  readonly periodEnd: string | null;
  readonly key: string;
}

export interface CostRow extends CostBucket {
  readonly userId: number | null;
  readonly feature: AiQuotaFeature;
  readonly period: QuotaPeriod;
  readonly periodStart: string;
  readonly periodKey: string;
}

export interface CostQuery {
  readonly userId?: number | null;
  readonly feature?: AiQuotaFeature | string;
  /** Period granularity used to window and bucket events. Default `day`. */
  readonly period?: QuotaPeriod;
  /** Evaluation instant; defaults to the service clock. */
  readonly at?: Date;
  /** Explicit inclusive lower bound (overrides the period window start). */
  readonly from?: Date;
  /** Explicit exclusive upper bound (overrides the period window end). */
  readonly to?: Date;
  /** When true, ignores the period window and aggregates every event. */
  readonly all?: boolean;
}

export interface CostAggregate {
  readonly period: QuotaPeriod;
  readonly periodStart: string | null;
  readonly periodEnd: string | null;
  readonly totalCostMicros: number;
  readonly totalInvocations: number;
  readonly totalTokensIn: number;
  readonly totalTokensOut: number;
  readonly byUser: Readonly<Record<string, UserCostBucket>>;
  readonly byFeature: Readonly<Record<string, FeatureCostBucket>>;
  readonly byPeriod: Readonly<Record<string, PeriodCostBucket>>;
  readonly rows: readonly CostRow[];
}

export interface QuotaPeriodWindow {
  readonly period: QuotaPeriod;
  readonly start: Date;
  readonly end: Date | null;
  readonly startIso: string;
  readonly endIso: string | null;
  readonly key: string;
}

export interface AiQuotaServiceOptions {
  readonly now?: () => Date;
  /** Inject a preconfigured entitlement service; otherwise one is created. */
  readonly entitlements?: EntitlementService;
  readonly repository?: BillingRepository;
  readonly defaultPeriod?: QuotaPeriod;
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Structured denial error. Extends `EntitlementError` so callers that only
 * know the billing entitlement error contract still treat every quota,
 * tier and availability denial as an entitlement failure.
 */
export class AiQuotaError extends EntitlementError {
  override readonly code: AiQuotaErrorCode;
  readonly reason: QuotaReason;
  readonly feature: AiQuotaFeature;
  readonly tier: PlanTier;
  readonly limit: number | null;
  readonly used: number;
  readonly remaining: number | null;
  readonly period: QuotaPeriod;
  readonly periodStart: string;
  readonly periodEnd: string | null;
  readonly resetsAt: string | null;
  readonly upgradePrompt: string | null;
  readonly upgradePromptFa: string | null;
  readonly locale: LocaleCode;

  constructor(params: {
    code: AiQuotaErrorCode;
    message: string;
    reason: QuotaReason;
    feature: AiQuotaFeature;
    tier: PlanTier;
    limit: number | null;
    used: number;
    remaining: number | null;
    period: QuotaPeriod;
    periodStart: string;
    periodEnd: string | null;
    resetsAt: string | null;
    upgradePrompt?: string | null;
    upgradePromptFa?: string | null;
    locale?: LocaleCode;
  }) {
    super(params.code, params.message);
    this.name = 'AiQuotaError';
    this.code = params.code;
    this.reason = params.reason;
    this.feature = params.feature;
    this.tier = params.tier;
    this.limit = params.limit;
    this.used = params.used;
    this.remaining = params.remaining;
    this.period = params.period;
    this.periodStart = params.periodStart;
    this.periodEnd = params.periodEnd;
    this.resetsAt = params.resetsAt;
    this.upgradePrompt = params.upgradePrompt ?? null;
    this.upgradePromptFa = params.upgradePromptFa ?? null;
    this.locale = params.locale ?? 'en';
  }
}

export function isAiQuotaError(value: unknown): value is AiQuotaError {
  return value instanceof AiQuotaError;
}

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

const FEATURE_SET: ReadonlySet<string> = new Set(AI_QUOTA_FEATURES);
const PERIOD_SET: ReadonlySet<string> = new Set(QUOTA_PERIODS);

export function isAiQuotaFeature(value: unknown): value is AiQuotaFeature {
  return typeof value === 'string' && FEATURE_SET.has(value);
}

export function isQuotaPeriod(value: unknown): value is QuotaPeriod {
  return typeof value === 'string' && PERIOD_SET.has(value);
}

/** Resolves canonical features and accepted aliases; throws on unknown names. */
export function normalizeQuotaFeature(value: unknown): AiQuotaFeature {
  if (typeof value === 'string') {
    const direct = FEATURE_SET.has(value) ? value : AI_FEATURE_ALIASES[value];
    if (direct !== undefined && FEATURE_SET.has(direct)) return direct as AiQuotaFeature;
  }
  throw new EntitlementError(
    'AI_INVALID_FEATURE',
    `Unknown AI feature "${String(value)}". Expected one of: ${AI_QUOTA_FEATURES.join(', ')}.`,
  );
}

/** Throws `EntitlementError('AI_INVALID_FEATURE')` for unknown features. */
export function assertQuotaFeature(value: unknown): AiQuotaFeature {
  return normalizeQuotaFeature(value);
}

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/**
 * Computes the UTC period window containing `at`.
 *
 *  - `day`: 00:00 UTC to the next 00:00 UTC
 *  - `week`: Monday 00:00 UTC (ISO week) to the next Monday
 *  - `month`: first day of the UTC month to the first of the next month
 *  - `total`: epoch to infinity (never resets)
 */
export function resolvePeriodWindow(period: QuotaPeriod, at: Date = new Date()): QuotaPeriodWindow {
  if (!isQuotaPeriod(period)) {
    throw new EntitlementError(
      'AI_INVALID_INPUT',
      `Unknown quota period "${String(period)}". Expected one of: ${QUOTA_PERIODS.join(', ')}.`,
    );
  }
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) {
    throw new EntitlementError('AI_INVALID_INPUT', 'A valid evaluation date is required.');
  }

  if (period === 'total') {
    const start = new Date(0);
    return {
      period,
      start,
      end: null,
      startIso: start.toISOString(),
      endIso: null,
      key: 'total',
    };
  }

  if (period === 'week') {
    const dayStart = startOfUtcDay(at);
    const offset = (dayStart.getUTCDay() + 6) % 7; // Monday = 0
    const start = new Date(dayStart.getTime() - offset * 86_400_000);
    const end = new Date(start.getTime() + 7 * 86_400_000);
    return {
      period,
      start,
      end,
      startIso: start.toISOString(),
      endIso: end.toISOString(),
      key: start.toISOString().slice(0, 10),
    };
  }

  if (period === 'month') {
    const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
    const end = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
    return {
      period,
      start,
      end,
      startIso: start.toISOString(),
      endIso: end.toISOString(),
      key: start.toISOString().slice(0, 7),
    };
  }

  const start = startOfUtcDay(at);
  const end = new Date(start.getTime() + 86_400_000);
  return {
    period,
    start,
    end,
    startIso: start.toISOString(),
    endIso: end.toISOString(),
    key: start.toISOString().slice(0, 10),
  };
}

/** Human-readable bucket key for a period window. */
export function quotaPeriodKey(period: QuotaPeriod, at: Date): string {
  return resolvePeriodWindow(period, at).key;
}

const FEATURE_LABELS: Readonly<Record<AiQuotaFeature, { en: string; fa: string }>> = Object.freeze({
  assistant: { en: 'AI cooking assistant', fa: 'دستیار آشپزی هوش مصنوعی' },
  recipe_generation: { en: 'AI recipe generation', fa: 'تولید دستورپخت با هوش مصنوعی' },
  substitution: { en: 'AI ingredient substitution', fa: 'جایگزینی مواد با هوش مصنوعی' },
  meal_plan: { en: 'AI meal planning', fa: 'برنامه‌ریزی وعده با هوش مصنوعی' },
  image_recognition: { en: 'AI image recognition', fa: 'تشخیص تصویر با هوش مصنوعی' },
});

const PERIOD_LABELS: Readonly<Record<QuotaPeriod, { en: string; fa: string }>> = Object.freeze({
  day: { en: 'day', fa: 'روز' },
  week: { en: 'week', fa: 'هفته' },
  month: { en: 'month', fa: 'ماه' },
  total: { en: 'lifetime', fa: 'کل دوره' },
});

const TIER_LABELS: Readonly<Record<PlanTier, { en: string; fa: string }>> = Object.freeze({
  free: { en: 'free', fa: 'رایگان' },
  premium: { en: 'premium', fa: 'ویژه' },
});

/** Localized upgrade prompt shown when a free account hits a quota limit. */
export function buildUpgradePrompt(params: {
  feature: AiQuotaFeature;
  tier: PlanTier;
  limit: number | null;
  period: QuotaPeriod;
  locale?: LocaleCode;
}): { en: string; fa: string } {
  const feature = FEATURE_LABELS[params.feature];
  const period = PERIOD_LABELS[params.period];
  const tier = TIER_LABELS[params.tier];
  const limitText = params.limit === null ? '∞' : String(params.limit);
  return {
    en:
      `You have reached the ${params.tier} plan limit of ${limitText} ` +
      `${feature.en} requests per ${period.en}. ` +
      (params.tier === 'free'
        ? 'Upgrade to Premium for higher AI limits and premium-only tools.'
        : 'Try again when the quota period resets.'),
    fa:
      `به سقف طرح ${tier.fa} یعنی ${limitText} درخواست ${feature.fa} در هر ${period.fa} رسیده‌اید. ` +
      (params.tier === 'free'
        ? 'برای افزایش سقف ابزارهای هوش مصنوعی و دسترسی به ابزارهای ویژه، به اشتراک ویژه ارتقا دهید.'
        : 'هنگام شروع دوره جدید دوباره تلاش کنید.'),
  };
}

/** Localized prompt for premium-only features tried by free accounts. */
export function buildPremiumOnlyPrompt(
  feature: AiQuotaFeature,
): { en: string; fa: string } {
  const label = FEATURE_LABELS[feature];
  return {
    en: `${label.en} is available to Premium subscribers only. Upgrade to Premium to unlock it.`,
    fa: `${label.fa} فقط برای مشترکان ویژه در دسترس است. برای فعال‌سازی به اشتراک ویژه ارتقا دهید.`,
  };
}

/** Localized prompt for features disabled by an administrator. */
export function buildDisabledPrompt(
  feature: AiQuotaFeature,
  scope: QuotaReason,
): { en: string; fa: string } {
  const label = FEATURE_LABELS[feature];
  const scopeEn =
    scope === 'global_disabled'
      ? 'AI tools are temporarily disabled'
      : scope === 'tier_disabled' || scope === 'tier_feature_disabled'
        ? 'This AI tool is temporarily disabled for your plan tier'
        : `${label.en} is temporarily disabled`;
  const scopeFa =
    scope === 'global_disabled'
      ? 'ابزارهای هوش مصنوعی موقتاً غیرفعال هستند'
      : scope === 'tier_disabled' || scope === 'tier_feature_disabled'
        ? 'این ابزار هوش مصنوعی موقتاً برای سطح طرح شما غیرفعال است'
        : `${label.fa} موقتاً غیرفعال است`;
  return {
    en: `${scopeEn}. Please try again later.`,
    fa: `${scopeFa}. لطفاً بعداً دوباره تلاش کنید.`,
  };
}

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

const COUNTERS_TABLE = 'ai_quota_counters';
const EVENTS_TABLE = 'ai_usage_events';

const QUOTA_DDL = `
CREATE TABLE IF NOT EXISTS ${COUNTERS_TABLE} (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL DEFAULT 0,
  feature TEXT NOT NULL,
  period TEXT NOT NULL CHECK (period IN ('day', 'week', 'month', 'total')),
  period_start TEXT NOT NULL,
  period_end TEXT,
  tier TEXT NOT NULL DEFAULT 'free',
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, feature, period, period_start)
);
CREATE INDEX IF NOT EXISTS idx_ai_quota_counters_lookup
  ON ${COUNTERS_TABLE} (user_id, feature, period, period_start);

CREATE TABLE IF NOT EXISTS ${EVENTS_TABLE} (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL DEFAULT 0,
  feature TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'free',
  cost_micros INTEGER NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
  tokens_in INTEGER NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out INTEGER NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  job_id INTEGER,
  period TEXT NOT NULL DEFAULT 'day',
  period_start TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (job_id)
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_events_user
  ON ${EVENTS_TABLE} (user_id, feature, created_at);
CREATE INDEX IF NOT EXISTS idx_ai_usage_events_created
  ON ${EVENTS_TABLE} (created_at);
`;

type Row = Record<string, unknown>;

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row !== undefined;
}

function columnNames(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
  return new Set(rows.map((row) => String(row.name)));
}

function ensureSchema(db: DatabaseSync): void {
  if (!tableExists(db, 'ai_jobs')) {
    throw new EntitlementError(
      'AI_INVALID_INPUT',
      'The ai_jobs table is missing. Apply the project migrations before using AI quotas.',
    );
  }
  db.exec(QUOTA_DDL);

  // Tolerate a pre-existing `quotas` table from migration 0006 by leaving it
  // untouched; this module owns its own period-keyed counters.
  const eventColumns = columnNames(db, EVENTS_TABLE);
  for (const [name, ddl] of [
    ['job_id', 'job_id INTEGER'],
    ['period', "period TEXT NOT NULL DEFAULT 'day'"],
    ['period_start', "period_start TEXT NOT NULL DEFAULT ''"],
  ] as const) {
    if (!eventColumns.has(name)) {
      db.exec(`ALTER TABLE ${EVENTS_TABLE} ADD COLUMN ${ddl}`);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Config parsing helpers                                                     */
/* -------------------------------------------------------------------------- */

function parseBoolean(raw: string | null, fallback: boolean): boolean {
  if (raw === null) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (['false', '0', 'off', 'no', 'disabled'].includes(normalized)) return false;
  if (['true', '1', 'on', 'yes', 'enabled'].includes(normalized)) return true;
  return fallback;
}

function parseLimitOverride(raw: string | null): { present: boolean; limit: number | null } {
  if (raw === null) return { present: false, limit: null };
  const normalized = raw.trim().toLowerCase();
  if (['unlimited', 'uncapped', 'null', 'none', 'infinity'].includes(normalized)) {
    return { present: true, limit: null };
  }
  const numeric = Number(normalized);
  if (!Number.isFinite(numeric)) return { present: false, limit: null };
  if (numeric < 0) return { present: true, limit: null };
  return { present: true, limit: Math.floor(numeric) };
}

function parsePeriod(raw: string | null): QuotaPeriod | null {
  if (raw === null) return null;
  const normalized = raw.trim().toLowerCase();
  if (isQuotaPeriod(normalized)) return normalized;
  if (normalized === 'daily') return 'day';
  if (normalized === 'weekly') return 'week';
  if (normalized === 'monthly') return 'month';
  if (normalized === 'lifetime' || normalized === 'all') return 'total';
  return null;
}

function parsePremiumOnlyList(raw: string | null): Set<AiQuotaFeature> | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return new Set();
  let items: unknown[];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    items = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    items = trimmed.split(',').map((item) => item.trim());
  }
  const result = new Set<AiQuotaFeature>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const normalized = AI_FEATURE_ALIASES[item.trim()];
    if (normalized !== undefined) result.add(normalized);
  }
  return result;
}

function nonNegativeInt(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function validateUserId(userId: unknown): number | null {
  if (userId === undefined || userId === null) return null;
  if (typeof userId !== 'number' || !Number.isInteger(userId) || userId < 0) {
    throw new EntitlementError('AI_INVALID_INPUT', 'userId must be a non-negative integer or null.');
  }
  return userId;
}

/* -------------------------------------------------------------------------- */
/* Service                                                                    */
/* -------------------------------------------------------------------------- */

interface InternalEvaluation {
  readonly decision: QuotaDecision;
  readonly feature: AiQuotaFeature;
  readonly tier: PlanTier;
  readonly planCode: string;
  readonly userId: number | null;
  readonly used: number;
  readonly limit: number | null;
  readonly period: QuotaPeriod;
  readonly window: QuotaPeriodWindow;
}

export class AiQuotaService {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private readonly entitlements: EntitlementService;
  private readonly defaultPeriod: QuotaPeriod;
  private readonly ownedRepository: BillingRepository | null;

  constructor(db: DatabaseSync, options: AiQuotaServiceOptions = {}) {
    this.db = db;
    this.clock = options.now ?? (() => new Date());
    this.defaultPeriod = isQuotaPeriod(options.defaultPeriod)
      ? options.defaultPeriod
      : DEFAULT_QUOTA_PERIOD;

    if (options.entitlements) {
      this.entitlements = options.entitlements;
      this.ownedRepository = null;
    } else {
      const repository =
        options.repository ?? new BillingRepository(db, { now: this.clock });
      this.ownedRepository = repository;
      this.entitlements = new EntitlementService(repository, { now: this.clock });
    }

    ensureSchema(db);
  }

  /** The entitlement service backing this quota service (for admin displays). */
  get entitlementService(): EntitlementService {
    return this.entitlements;
  }

  /* --------------------------- config (fresh reads) ------------------------ */

  private readConfig(key: string): string | null {
    if (!tableExists(this.db, 'config')) return null;
    const row = this.db
      .prepare('SELECT value FROM config WHERE key = ?')
      .get(key) as Row | undefined;
    if (row === undefined) return null;
    return row.value === null || row.value === undefined ? null : String(row.value);
  }

  private readConfigBool(key: string, fallback: boolean): boolean {
    return parseBoolean(this.readConfig(key), fallback);
  }

  /**
   * A flag is disabled when either conventional key spelling is explicitly
   * false. Missing keys keep the fallback.
   */
  private readConfigBoolAny(keys: readonly string[], fallback: boolean): boolean {
    let value = fallback;
    for (const key of keys) {
      const raw = this.readConfig(key);
      if (raw !== null) value = parseBoolean(raw, value);
    }
    return value;
  }

  private featureSuffixes(feature: AiQuotaFeature): readonly string[] {
    return FEATURE_CONFIG_SUFFIXES[feature];
  }

  private resolvePeriod(feature: AiQuotaFeature, tier: PlanTier, override?: QuotaPeriod): QuotaPeriod {
    if (override !== undefined) {
      if (!isQuotaPeriod(override)) {
        throw new EntitlementError(
          'AI_INVALID_INPUT',
          `Unknown quota period "${String(override)}".`,
        );
      }
      return override;
    }
    const suffixes = this.featureSuffixes(feature);
    // Tier+feature override, then feature override, then global, then default.
    for (const suffix of suffixes) {
      const period = parsePeriod(this.readConfig(`ai_${tier}_${suffix}_quota_period`));
      if (period !== null) return period;
    }
    for (const suffix of suffixes) {
      const period = parsePeriod(this.readConfig(`ai_${suffix}_quota_period`));
      if (period !== null) return period;
    }
    const global = parsePeriod(this.readConfig(QUOTA_PERIOD_CONFIG_KEY));
    return global ?? this.defaultPeriod;
  }

  private premiumOnlyFeatures(): Set<AiQuotaFeature> {
    const configured = parsePremiumOnlyList(this.readConfig(PREMIUM_ONLY_CONFIG_KEY));
    if (configured !== null) return configured;
    const result = new Set<AiQuotaFeature>();
    for (const feature of AI_QUOTA_FEATURES) {
      const defaults = DEFAULT_FEATURE_QUOTAS[feature];
      if (!defaults.free.enabled) result.add(feature);
    }
    return result;
  }

  private entitlementRule(
    snapshot: EntitlementSnapshot,
    feature: AiQuotaFeature,
  ): { enabled: boolean; limit: number | null; known: boolean } {
    const name = ENTITLEMENT_FEATURES[feature];
    const entry = snapshot.entitlements[name];
    if (entry !== undefined) {
      return { enabled: entry.enabled, limit: entry.limit, known: true };
    }
    const defaults = DEFAULT_FEATURE_QUOTAS[feature][snapshot.tier];
    return { enabled: defaults.enabled, limit: defaults.limit, known: false };
  }

  private resolveLimit(feature: AiQuotaFeature, tier: PlanTier, snapshot: EntitlementSnapshot): {
    enabled: boolean;
    limit: number | null;
    premiumOnly: boolean;
  } {
    const rule = this.entitlementRule(snapshot, feature);
    const defaults = DEFAULT_FEATURE_QUOTAS[feature][tier];

    let limit = rule.known ? rule.limit : defaults.limit;
    const suffixes = this.featureSuffixes(feature);

    // Explicit per-tier per-feature overrides, e.g. ai_free_assistant_quota.
    let limitOverridden = false;
    for (const suffix of suffixes) {
      for (const key of [`ai_${tier}_${suffix}_quota`, `ai_${tier}_${suffix}_limit`]) {
        const parsed = parseLimitOverride(this.readConfig(key));
        if (parsed.present) {
          limit = parsed.limit;
          limitOverridden = true;
          break;
        }
      }
      if (limitOverridden) break;
    }

    // Legacy/scalar daily limit keys drive the assistant quota.
    if (!limitOverridden && feature === 'assistant') {
      const key = tier === 'premium' ? 'ai_premium_daily_limit' : 'ai_free_daily_limit';
      const parsed = parseLimitOverride(this.readConfig(key));
      if (parsed.present) limit = parsed.limit;
    }

    const premiumOnly = tier === 'free' && !rule.enabled
      ? true
      : this.premiumOnlyFeatures().has(feature);

    return { enabled: rule.enabled, limit, premiumOnly };
  }

  private readAvailability(
    feature: AiQuotaFeature,
    tier: PlanTier,
    snapshot: EntitlementSnapshot,
  ): { allowed: boolean; reason: QuotaReason; limit: number | null; premiumOnly: boolean } {
    const resolved = this.resolveLimit(feature, tier, snapshot);

    if (!this.readConfigBool(AI_MASTER_CONFIG_KEY, true)) {
      return { allowed: false, reason: 'global_disabled', limit: resolved.limit, premiumOnly: resolved.premiumOnly };
    }

    const featureKeys = [FEATURE_CONFIG_KEYS[feature]];
    if (feature === 'meal_plan') featureKeys.push('ai_meal_plan_enabled');
    if (!this.readConfigBoolAny(featureKeys, true)) {
      return { allowed: false, reason: 'feature_disabled', limit: resolved.limit, premiumOnly: resolved.premiumOnly };
    }

    if (!this.readConfigBoolAny([`ai_${tier}_enabled`, `ai_enabled_${tier}`], true)) {
      return { allowed: false, reason: 'tier_disabled', limit: resolved.limit, premiumOnly: resolved.premiumOnly };
    }

    const tierFeatureKeys: string[] = [];
    for (const suffix of this.featureSuffixes(feature)) {
      tierFeatureKeys.push(`ai_${tier}_${suffix}_enabled`, `ai_${suffix}_${tier}_enabled`);
    }
    if (!this.readConfigBoolAny(tierFeatureKeys, true)) {
      return { allowed: false, reason: 'tier_feature_disabled', limit: resolved.limit, premiumOnly: resolved.premiumOnly };
    }

    if (tier === 'free' && resolved.premiumOnly) {
      return { allowed: false, reason: 'premium_required', limit: resolved.limit, premiumOnly: resolved.premiumOnly };
    }

    if (!resolved.enabled) {
      return {
        allowed: false,
        reason: tier === 'premium' ? 'not_entitled' : 'premium_required',
        limit: resolved.limit,
        premiumOnly: resolved.premiumOnly,
      };
    }

    return { allowed: true, reason: 'allowed', limit: resolved.limit, premiumOnly: resolved.premiumOnly };
  }

  /* ------------------------------ counters -------------------------------- */

  private counterUserId(userId: number | null): number {
    return userId ?? 0;
  }

  private readUsed(userKey: number, feature: AiQuotaFeature, window: QuotaPeriodWindow): number {
    const row = this.db
      .prepare(
        `SELECT used_count FROM ${COUNTERS_TABLE}
          WHERE user_id = ? AND feature = ? AND period = ? AND period_start = ?`,
      )
      .get(userKey, feature, window.period, window.startIso) as Row | undefined;
    if (row === undefined) return 0;
    return nonNegativeInt(row.used_count, 0);
  }

  private incrementCounter(
    userKey: number,
    feature: AiQuotaFeature,
    tier: PlanTier,
    window: QuotaPeriodWindow,
    at: Date,
  ): number {
    const timestamp = at.toISOString();
    this.db
      .prepare(
        `INSERT INTO ${COUNTERS_TABLE}
           (user_id, feature, period, period_start, period_end, tier, used_count,
            last_used_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT (user_id, feature, period, period_start) DO UPDATE SET
           used_count = ${COUNTERS_TABLE}.used_count + 1,
           period_end = excluded.period_end,
           tier = excluded.tier,
           last_used_at = excluded.last_used_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        userKey,
        feature,
        window.period,
        window.startIso,
        window.endIso,
        tier,
        timestamp,
        timestamp,
        timestamp,
      );
    return this.readUsed(userKey, feature, window);
  }

  /* ------------------------------ evaluation ------------------------------- */

  private evaluate(
    rawFeature: AiQuotaFeature | string,
    userIdInput: number | null | undefined,
    options: QuotaCheckOptions,
  ): InternalEvaluation {
    const feature = normalizeQuotaFeature(rawFeature);
    const userId = validateUserId(userIdInput);
    const at = options.at ?? this.clock();
    const locale: LocaleCode = options.locale === 'fa' ? 'fa' : 'en';

    const snapshot = this.entitlements.resolve(userId, { at });
    const tier = snapshot.tier;
    const planCode = snapshot.planCode;
    const period = this.resolvePeriod(feature, tier, options.period);
    const window = resolvePeriodWindow(period, at);
    const availability = this.readAvailability(feature, tier, snapshot);
    const userKey = this.counterUserId(userId);
    const used = this.readUsed(userKey, feature, window);
    const limit = availability.limit;
    const remaining = limit === null ? null : Math.max(0, limit - used);

    const resetsAt = window.endIso;

    let allowed = availability.allowed;
    let reason = availability.reason;
    let errorCode: AiQuotaErrorCode | null = null;
    let prompt: { en: string; fa: string } | null = null;

    if (!allowed) {
      if (reason === 'premium_required') {
        errorCode = 'AI_PREMIUM_FEATURE_REQUIRED';
        prompt = buildPremiumOnlyPrompt(feature);
      } else if (reason === 'not_entitled') {
        errorCode = 'AI_NOT_ENTITLED';
      } else {
        errorCode = 'AI_FEATURE_DISABLED';
        prompt = buildDisabledPrompt(feature, reason);
      }
    } else if (limit !== null && used >= limit) {
      allowed = false;
      reason = 'quota_exhausted';
      errorCode = 'AI_QUOTA_EXHAUSTED';
      prompt = buildUpgradePrompt({ feature, tier, limit, period, locale });
    }

    const decision: QuotaDecision = Object.freeze({
      allowed,
      feature,
      tier,
      planCode,
      reason,
      errorCode,
      limit,
      used,
      remaining,
      period,
      periodStart: window.startIso,
      periodEnd: window.endIso,
      resetsAt,
      upgradePrompt: prompt ? prompt.en : null,
      upgradePromptFa: prompt ? prompt.fa : null,
    });

    return {
      decision,
      feature,
      tier,
      planCode,
      userId,
      used,
      limit,
      period,
      window,
    };
  }

  private errorFrom(evaluation: InternalEvaluation, locale: LocaleCode): AiQuotaError {
    const decision = evaluation.decision;
    const code = decision.errorCode ?? 'AI_FEATURE_DISABLED';
    const prompt =
      locale === 'fa'
        ? (decision.upgradePromptFa ?? decision.upgradePrompt)
        : (decision.upgradePrompt ?? decision.upgradePromptFa);
    const message = prompt ?? `AI feature ${decision.feature} is not available (${decision.reason}).`;
    return new AiQuotaError({
      code,
      message,
      reason: decision.reason,
      feature: decision.feature,
      tier: decision.tier,
      limit: decision.limit,
      used: decision.used,
      remaining: decision.remaining,
      period: decision.period,
      periodStart: decision.periodStart,
      periodEnd: decision.periodEnd,
      resetsAt: decision.resetsAt,
      upgradePrompt: decision.upgradePrompt,
      upgradePromptFa: decision.upgradePromptFa,
      locale,
    });
  }

  /* -------------------------------- public API ----------------------------- */

  /**
   * Evaluates an invocation without consuming quota. Never throws for quota,
   * tier or availability denials; those are returned as `allowed: false`.
   */
  check(
    userId: number | null | undefined,
    feature: AiQuotaFeature | string,
    options: QuotaCheckOptions = {},
  ): QuotaDecision {
    return this.evaluate(feature, userId, options).decision;
  }

  /** Alias for {@link check}. */
  checkQuota(
    userId: number | null | undefined,
    feature: AiQuotaFeature | string,
    options: QuotaCheckOptions = {},
  ): QuotaDecision {
    return this.check(userId, feature, options);
  }

  /** True when the next invocation would be allowed. */
  canUse(
    userId: number | null | undefined,
    feature: AiQuotaFeature | string,
    options: QuotaCheckOptions = {},
  ): boolean {
    return this.check(userId, feature, options).allowed;
  }

  /**
   * Throws a structured {@link AiQuotaError} when the invocation is denied:
   * `AI_QUOTA_EXHAUSTED` (with upgrade prompt), `AI_PREMIUM_FEATURE_REQUIRED`
   * (entitlement error), or `AI_FEATURE_DISABLED` / `AI_NOT_ENTITLED`.
   */
  assertAvailable(
    userId: number | null | undefined,
    feature: AiQuotaFeature | string,
    options: QuotaCheckOptions = {},
  ): QuotaDecision {
    const evaluation = this.evaluate(feature, userId, options);
    if (!evaluation.decision.allowed) {
      throw this.errorFrom(evaluation, options.locale === 'fa' ? 'fa' : 'en');
    }
    return evaluation.decision;
  }

  /**
   * Atomically checks and consumes one quota unit. Throws {@link AiQuotaError}
   * when denied; the counter is untouched on denial.
   */
  consume(
    userId: number | null | undefined,
    feature: AiQuotaFeature | string,
    options: QuotaCheckOptions = {},
  ): QuotaConsumption {
    const evaluation = this.evaluate(feature, userId, options);
    const decision = evaluation.decision;
    if (!decision.allowed) {
      throw this.errorFrom(evaluation, options.locale === 'fa' ? 'fa' : 'en');
    }
    const at = options.at ?? this.clock();
    const userKey = this.counterUserId(evaluation.userId);
    const used = this.incrementCounter(
      userKey,
      evaluation.feature,
      evaluation.tier,
      evaluation.window,
      at,
    );
    return Object.freeze({
      feature: evaluation.feature,
      tier: evaluation.tier,
      planCode: evaluation.planCode,
      limit: evaluation.limit,
      used,
      remaining:
        evaluation.limit === null ? null : Math.max(0, evaluation.limit - used),
      uncapped: evaluation.limit === null,
      period: evaluation.period,
      periodStart: evaluation.window.startIso,
      periodEnd: evaluation.window.endIso,
      resetsAt: evaluation.window.endIso,
      consumedAt: at.toISOString(),
    });
  }

  /** Alias for {@link consume}. */
  consumeQuota(
    userId: number | null | undefined,
    feature: AiQuotaFeature | string,
    options: QuotaCheckOptions = {},
  ): QuotaConsumption {
    return this.consume(userId, feature, options);
  }

  /** Availability of every AI feature for one user. */
  listAvailability(
    userId: number | null | undefined,
    options: QuotaCheckOptions = {},
  ): Record<AiQuotaFeature, QuotaDecision> {
    const result = {} as Record<AiQuotaFeature, QuotaDecision>;
    for (const feature of AI_QUOTA_FEATURES) {
      result[feature] = this.check(userId, feature, options);
    }
    return result;
  }

  /** Reads the raw counter row for the current (or supplied) period. */
  getUsage(
    userId: number | null | undefined,
    feature: AiQuotaFeature | string,
    options: QuotaCheckOptions = {},
  ): {
    feature: AiQuotaFeature;
    tier: PlanTier;
    limit: number | null;
    used: number;
    remaining: number | null;
    period: QuotaPeriod;
    periodStart: string;
    periodEnd: string | null;
    resetsAt: string | null;
  } {
    const decision = this.check(userId, feature, options);
    return {
      feature: decision.feature,
      tier: decision.tier,
      limit: decision.limit,
      used: decision.used,
      remaining: decision.remaining,
      period: decision.period,
      periodStart: decision.periodStart,
      periodEnd: decision.periodEnd,
      resetsAt: decision.resetsAt,
    };
  }

  /* -------------------------- usage & cost ledger -------------------------- */

  /**
   * Records one invocation in the usage ledger, optionally incrementing the
   * quota counter. Cost is stored as exact integer micros.
   */
  recordUsage(input: UsageRecordInput): UsageEvent {
    if (input === null || typeof input !== 'object') {
      throw new EntitlementError('AI_INVALID_INPUT', 'Usage input must be an object.');
    }
    const feature = normalizeQuotaFeature(input.feature);
    const userId = validateUserId(input.userId);
    const at = input.at ?? this.clock();
    if (!(at instanceof Date) || Number.isNaN(at.getTime())) {
      throw new EntitlementError('AI_INVALID_INPUT', 'at must be a valid Date.');
    }

    const costMicros = input.costMicros === undefined ? 0 : input.costMicros;
    if (typeof costMicros !== 'number' || !Number.isFinite(costMicros) || costMicros < 0) {
      throw new EntitlementError('AI_INVALID_INPUT', 'costMicros must be a non-negative number.');
    }
    let jobId: number | null = null;
    if (input.jobId !== undefined && input.jobId !== null) {
      if (typeof input.jobId !== 'number' || !Number.isInteger(input.jobId) || input.jobId < 0) {
        throw new EntitlementError('AI_INVALID_INPUT', 'jobId must be a non-negative integer or null.');
      }
      jobId = input.jobId;
    }

    const snapshot = this.entitlements.resolve(userId, { at });
    const tier = snapshot.tier;
    const period = this.resolvePeriod(feature, tier);
    const window = resolvePeriodWindow(period, at);
    const userKey = this.counterUserId(userId);
    const timestamp = at.toISOString();

    const insert = this.db
      .prepare(
        `INSERT OR IGNORE INTO ${EVENTS_TABLE}
           (user_id, feature, tier, cost_micros, tokens_in, tokens_out, job_id,
            period, period_start, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        userKey,
        feature,
        userId === null ? 'guest' : tier,
        Math.floor(costMicros),
        nonNegativeInt(input.tokensIn, 0),
        nonNegativeInt(input.tokensOut, 0),
        jobId,
        period,
        window.startIso,
        timestamp,
      );

    const inserted = Number(insert.changes) > 0;
    if (inserted && input.countQuota !== false) {
      this.incrementCounter(userKey, feature, tier, window, at);
    }

    let row: Row | undefined;
    if (inserted) {
      row = this.db
        .prepare(`SELECT * FROM ${EVENTS_TABLE} WHERE id = ?`)
        .get(Number(insert.lastInsertRowid)) as Row | undefined;
    } else if (jobId !== null) {
      row = this.db
        .prepare(`SELECT * FROM ${EVENTS_TABLE} WHERE job_id = ?`)
        .get(jobId) as Row | undefined;
    }
    if (row === undefined) {
      throw new EntitlementError('AI_INVALID_INPUT', 'Usage event could not be recorded.');
    }
    return this.mapEvent(row);
  }

  /** Alias for {@link recordUsage}. */
  recordInvocation(input: UsageRecordInput): UsageEvent {
    return this.recordUsage(input);
  }

  /** Records a completed `ai_jobs` row, if it has not been recorded already. */
  recordJob(jobId: number): UsageEvent | null {
    if (!tableExists(this.db, 'ai_jobs')) return null;
    const row = this.db
      .prepare('SELECT * FROM ai_jobs WHERE id = ?')
      .get(jobId) as Row | undefined;
    if (row === undefined) return null;
    const existing = this.db
      .prepare(`SELECT * FROM ${EVENTS_TABLE} WHERE job_id = ?`)
      .get(jobId) as Row | undefined;
    if (existing !== undefined) return this.mapEvent(existing);

    const rawType = String(row.type ?? '');
    const feature = normalizeQuotaFeature(rawType);
    const createdAt = new Date(String(row.created_at ?? this.clock().toISOString()));
    return this.recordUsage({
      userId: row.user_id === null || row.user_id === undefined ? null : Number(row.user_id),
      feature,
      costMicros: nonNegativeInt(row.cost_micros, 0),
      tokensIn: nonNegativeInt(row.tokens_in, 0),
      tokensOut: nonNegativeInt(row.tokens_out, 0),
      jobId,
      at: Number.isNaN(createdAt.getTime()) ? this.clock() : createdAt,
    });
  }

  listUsageEvents(filter: {
    userId?: number | null;
    feature?: AiQuotaFeature | string;
  } = {}): UsageEvent[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.userId !== undefined) {
      where.push('user_id = ?');
      params.push(filter.userId === null ? 0 : filter.userId);
    }
    if (filter.feature !== undefined) {
      where.push('feature = ?');
      params.push(normalizeQuotaFeature(filter.feature));
    }
    const sql =
      `SELECT * FROM ${EVENTS_TABLE}` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ' ORDER BY id ASC';
    return (this.db.prepare(sql).all(...params) as Row[]).map((row) => this.mapEvent(row));
  }

  private mapEvent(row: Row): UsageEvent {
    const tierValue = String(row.tier ?? 'free');
    const userId = Number(row.user_id ?? 0);
    return {
      id: Number(row.id ?? 0),
      userId: userId === 0 ? null : userId,
      feature: normalizeQuotaFeature(String(row.feature)),
      tier: tierValue === 'premium' || tierValue === 'free' ? (tierValue as PlanTier) : 'guest',
      costMicros: nonNegativeInt(row.cost_micros, 0),
      tokensIn: nonNegativeInt(row.tokens_in, 0),
      tokensOut: nonNegativeInt(row.tokens_out, 0),
      jobId:
        row.job_id === null || row.job_id === undefined ? null : Number(row.job_id),
      period: isQuotaPeriod(String(row.period)) ? (String(row.period) as QuotaPeriod) : 'day',
      periodStart: String(row.period_start ?? ''),
      createdAt: String(row.created_at ?? ''),
    };
  }

  /**
   * Aggregates estimated AI cost per user, per feature and per period.
   *
   * By default the window is the period containing `at` (day by default);
   * pass `all: true` or explicit `from`/`to` bounds to widen it. Rows from
   * `ai_jobs` that have not been copied into the ledger are included so
   * direct job invocations are counted once and only once.
   */
  aggregateCost(query: CostQuery = {}): CostAggregate {
    const period = query.period ?? 'day';
    if (!isQuotaPeriod(period)) {
      throw new EntitlementError('AI_INVALID_INPUT', `Unknown quota period "${String(period)}".`);
    }
    const at = query.at ?? this.clock();
    const window = resolvePeriodWindow(period, at);
    const all = query.all === true && query.from === undefined && query.to === undefined;

    const lowerIso = query.from ? query.from.toISOString() : all ? null : window.startIso;
    const upperIso = query.to ? query.to.toISOString() : all ? null : window.endIso;

    let featureFilter: AiQuotaFeature | null = null;
    if (query.feature !== undefined) featureFilter = normalizeQuotaFeature(query.feature);

    let userFilter: number | null | undefined = undefined;
    if (query.userId !== undefined) {
      userFilter = query.userId === null ? 0 : query.userId;
    }

    interface RawEvent {
      userId: number;
      feature: AiQuotaFeature;
      costMicros: number;
      tokensIn: number;
      tokensOut: number;
      createdAt: Date;
    }

    const events: RawEvent[] = [];

    const where: string[] = [];
    const params: (string | number)[] = [];
    if (lowerIso !== null) {
      where.push('created_at >= ?');
      params.push(lowerIso);
    }
    if (upperIso !== null) {
      where.push('created_at < ?');
      params.push(upperIso);
    }
    if (userFilter !== undefined) {
      where.push('user_id = ?');
      params.push(userFilter);
    }
    if (featureFilter !== null) {
      where.push('feature = ?');
      params.push(featureFilter);
    }
    const ledgerSql =
      `SELECT * FROM ${EVENTS_TABLE}` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ' ORDER BY created_at ASC, id ASC';
    for (const row of this.db.prepare(ledgerSql).all(...params) as Row[]) {
      const created = new Date(String(row.created_at));
      if (Number.isNaN(created.getTime())) continue;
      events.push({
        userId: Number(row.user_id ?? 0),
        feature: normalizeQuotaFeature(String(row.feature)),
        costMicros: nonNegativeInt(row.cost_micros, 0),
        tokensIn: nonNegativeInt(row.tokens_in, 0),
        tokensOut: nonNegativeInt(row.tokens_out, 0),
        createdAt: created,
      });
    }

    // Include ai_jobs rows that never made it into the ledger.
    if (tableExists(this.db, 'ai_jobs')) {
      const jobWhere: string[] = ["status = 'succeeded'"];
      const jobParams: (string | number)[] = [];
      if (lowerIso !== null) {
        jobWhere.push('created_at >= ?');
        jobParams.push(lowerIso);
      }
      if (upperIso !== null) {
        jobWhere.push('created_at < ?');
        jobParams.push(upperIso);
      }
      if (userFilter !== undefined) {
        jobWhere.push('user_id = ?');
        jobParams.push(userFilter);
      }
      if (featureFilter !== null) {
        jobWhere.push('type = ?');
        jobParams.push(featureFilter);
      }
      const jobSql =
        `SELECT * FROM ai_jobs WHERE ${jobWhere.join(' AND ')} AND id NOT IN ` +
        `(SELECT job_id FROM ${EVENTS_TABLE} WHERE job_id IS NOT NULL) ORDER BY created_at ASC, id ASC`;
      for (const row of this.db.prepare(jobSql).all(...jobParams) as Row[]) {
        const created = new Date(String(row.created_at));
        if (Number.isNaN(created.getTime())) continue;
        const rawType = String(row.type ?? '');
        if (!(rawType in AI_FEATURE_ALIASES)) continue;
        events.push({
          userId: row.user_id === null || row.user_id === undefined ? 0 : Number(row.user_id),
          feature: normalizeQuotaFeature(rawType),
          costMicros: nonNegativeInt(row.cost_micros, 0),
          tokensIn: nonNegativeInt(row.tokens_in, 0),
          tokensOut: nonNegativeInt(row.tokens_out, 0),
          createdAt: created,
        });
      }
    }

    const emptyBucket = (): { costMicros: number; invocations: number; tokensIn: number; tokensOut: number } => ({
      costMicros: 0,
      invocations: 0,
      tokensIn: 0,
      tokensOut: 0,
    });

    let totalCostMicros = 0;
    let totalInvocations = 0;
    let totalTokensIn = 0;
    let totalTokensOut = 0;
    const byUser: Record<string, UserCostBucket> = {};
    const byFeature: Record<string, FeatureCostBucket> = {};
    const byPeriod: Record<string, PeriodCostBucket> = {};
    const rowMap = new Map<string, CostRow>();

    for (const event of events) {
      const eventWindow = resolvePeriodWindow(period, event.createdAt);
      const userKey = event.userId === 0 ? 'guest' : String(event.userId);

      totalCostMicros += event.costMicros;
      totalInvocations += 1;
      totalTokensIn += event.tokensIn;
      totalTokensOut += event.tokensOut;

      const userBucket = byUser[userKey] ?? {
        userId: event.userId === 0 ? null : event.userId,
        ...emptyBucket(),
      };
      byUser[userKey] = {
        ...userBucket,
        costMicros: userBucket.costMicros + event.costMicros,
        invocations: userBucket.invocations + 1,
        tokensIn: userBucket.tokensIn + event.tokensIn,
        tokensOut: userBucket.tokensOut + event.tokensOut,
      };

      const featureBucket = byFeature[event.feature] ?? {
        feature: event.feature,
        ...emptyBucket(),
      };
      byFeature[event.feature] = {
        ...featureBucket,
        costMicros: featureBucket.costMicros + event.costMicros,
        invocations: featureBucket.invocations + 1,
        tokensIn: featureBucket.tokensIn + event.tokensIn,
        tokensOut: featureBucket.tokensOut + event.tokensOut,
      };

      const periodBucket = byPeriod[eventWindow.key] ?? {
        period,
        periodStart: eventWindow.startIso,
        periodEnd: eventWindow.endIso,
        key: eventWindow.key,
        ...emptyBucket(),
      };
      byPeriod[eventWindow.key] = {
        ...periodBucket,
        costMicros: periodBucket.costMicros + event.costMicros,
        invocations: periodBucket.invocations + 1,
        tokensIn: periodBucket.tokensIn + event.tokensIn,
        tokensOut: periodBucket.tokensOut + event.tokensOut,
      };

      const rowKey = `${userKey}|${event.feature}|${eventWindow.startIso}`;
      const costRow = rowMap.get(rowKey) ?? {
        userId: event.userId === 0 ? null : event.userId,
        feature: event.feature,
        period,
        periodStart: eventWindow.startIso,
        periodKey: eventWindow.key,
        ...emptyBucket(),
      };
      rowMap.set(rowKey, {
        ...costRow,
        costMicros: costRow.costMicros + event.costMicros,
        invocations: costRow.invocations + 1,
        tokensIn: costRow.tokensIn + event.tokensIn,
        tokensOut: costRow.tokensOut + event.tokensOut,
      });
    }

    return Object.freeze({
      period,
      periodStart: all ? null : window.startIso,
      periodEnd: all ? null : window.endIso,
      totalCostMicros,
      totalInvocations,
      totalTokensIn,
      totalTokensOut,
      byUser: Object.freeze(byUser),
      byFeature: Object.freeze(byFeature),
      byPeriod: Object.freeze(byPeriod),
      rows: Object.freeze(Array.from(rowMap.values())),
    });
  }

  /** Releases any resources; the service never owns the shared DB handle. */
  close(): void {
    void this.ownedRepository;
  }
}

/** Convenience factory. */
export function createAiQuotaService(
  db: DatabaseSync,
  options: AiQuotaServiceOptions = {},
): AiQuotaService {
  return new AiQuotaService(db, options);
}

export { isEntitlementError };
export type { AiJobFeature };
