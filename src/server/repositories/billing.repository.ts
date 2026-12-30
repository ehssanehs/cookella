/**
 * SQLite repository for plans, subscriptions, invoices and entitlements
 * (PRD section 14, 27).
 *
 * Owns every query behind:
 *  - data-driven plans with bilingual names, tier, trial length and features,
 *  - per-currency / per-interval / per-country prices,
 *  - plan and user entitlement rules (feature enabled flag + optional limit),
 *  - subscription purchase, renewal, cancellation and expiry, each recording
 *    its status transition in `subscription_events`,
 *  - invoice history joined with the subscription's plan and interval,
 *  - coupons applied at purchase time (percent or fixed discount with limits),
 *  - billing configuration (`base_currency`, `default_currency`,
 *    `supported_currencies`, `exchange_rates`) read live from `config`.
 *
 * The repository never opens its own connection: callers pass an open
 * `node:sqlite` `DatabaseSync` handle. Its DDL matches migration 0005 and is
 * created idempotently, so the same code runs against a migrated/seeded
 * database, a brand-new file, and an isolated in-memory test database.
 */
import type { DatabaseSync } from 'node:sqlite';

import {
  BillingError,
  isBillingError,
} from '../domain/billing/errors.ts';
import {
  convertFromBase,
  normalizeCurrency,
} from '../domain/billing/currency.ts';
import {
  LocalPaymentProvider,
  type BillingInterval,
  type PaymentProvider,
} from '../domain/billing/payment-provider.ts';
import { withSavepoint } from './sql-utils.ts';

export { BillingError, isBillingError };
export type { BillingInterval };

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const PLANS_TABLE = 'plans';
export const PLAN_PRICES_TABLE = 'plan_prices';
export const SUBSCRIPTIONS_TABLE = 'subscriptions';
export const INVOICES_TABLE = 'invoices';
export const COUPONS_TABLE = 'coupons';
export const COUPON_USAGE_TABLE = 'coupon_usage';
export const ENTITLEMENTS_TABLE = 'entitlements';
export const SUBSCRIPTION_EVENTS_TABLE = 'subscription_events';
export const BILLING_CONFIG_TABLE = 'config';

/**
 * Idempotent DDL mirroring migration 0005 plus the lifecycle event log and the
 * `config` table from migration 0006.
 */
export const BILLING_DDL = `
CREATE TABLE IF NOT EXISTS ${PLANS_TABLE} (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name_en TEXT NOT NULL,
  name_fa TEXT NOT NULL,
  description_en TEXT,
  description_fa TEXT,
  tier TEXT NOT NULL DEFAULT 'free' CHECK (tier IN ('free', 'premium')),
  features TEXT NOT NULL DEFAULT '[]',
  trial_days INTEGER NOT NULL DEFAULT 0 CHECK (trial_days >= 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS ${PLAN_PRICES_TABLE} (
  id INTEGER PRIMARY KEY,
  plan_id INTEGER NOT NULL REFERENCES ${PLANS_TABLE} (id) ON DELETE CASCADE,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  interval TEXT NOT NULL CHECK (interval IN ('monthly', 'annual')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  country_code TEXT NOT NULL DEFAULT '*',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (plan_id, currency, interval, country_code)
);
CREATE INDEX IF NOT EXISTS idx_plan_prices_plan_id ON ${PLAN_PRICES_TABLE} (plan_id);

CREATE TABLE IF NOT EXISTS ${SUBSCRIPTIONS_TABLE} (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  plan_id INTEGER NOT NULL REFERENCES ${PLANS_TABLE} (id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'trialing', 'active', 'past_due', 'canceled', 'expired')),
  interval TEXT NOT NULL DEFAULT 'monthly' CHECK (interval IN ('monthly', 'annual')),
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
  provider TEXT NOT NULL DEFAULT 'local',
  provider_customer_id TEXT,
  provider_subscription_id TEXT,
  started_at TEXT,
  current_period_start TEXT,
  current_period_end TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0 CHECK (cancel_at_period_end IN (0, 1)),
  canceled_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON ${SUBSCRIPTIONS_TABLE} (user_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_plan_id ON ${SUBSCRIPTIONS_TABLE} (plan_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_status ON ${SUBSCRIPTIONS_TABLE} (status);

CREATE TABLE IF NOT EXISTS ${COUPONS_TABLE} (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  description TEXT,
  discount_type TEXT NOT NULL CHECK (discount_type IN ('percent', 'fixed')),
  discount_value INTEGER NOT NULL CHECK (discount_value > 0),
  currency TEXT CHECK (currency IS NULL OR length(currency) = 3),
  max_redemptions INTEGER CHECK (max_redemptions IS NULL OR max_redemptions > 0),
  redemption_count INTEGER NOT NULL DEFAULT 0 CHECK (redemption_count >= 0),
  per_user_limit INTEGER NOT NULL DEFAULT 1 CHECK (per_user_limit > 0),
  min_amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (min_amount_cents >= 0),
  applies_to_plan_id INTEGER REFERENCES ${PLANS_TABLE} (id) ON DELETE SET NULL,
  starts_at TEXT,
  expires_at TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (discount_type <> 'percent' OR discount_value BETWEEN 1 AND 100)
);
CREATE INDEX IF NOT EXISTS idx_coupons_is_active ON ${COUPONS_TABLE} (is_active);

CREATE TABLE IF NOT EXISTS ${INVOICES_TABLE} (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  subscription_id INTEGER REFERENCES ${SUBSCRIPTIONS_TABLE} (id) ON DELETE SET NULL,
  coupon_id INTEGER REFERENCES ${COUPONS_TABLE} (id) ON DELETE SET NULL,
  number TEXT NOT NULL UNIQUE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('draft', 'open', 'paid', 'void', 'unpaid')),
  provider TEXT NOT NULL DEFAULT 'local',
  provider_invoice_id TEXT,
  issued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  paid_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_invoices_user_id ON ${INVOICES_TABLE} (user_id);
CREATE INDEX IF NOT EXISTS idx_invoices_subscription_id ON ${INVOICES_TABLE} (subscription_id);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON ${INVOICES_TABLE} (status);

CREATE TABLE IF NOT EXISTS ${COUPON_USAGE_TABLE} (
  id INTEGER PRIMARY KEY,
  coupon_id INTEGER NOT NULL REFERENCES ${COUPONS_TABLE} (id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  invoice_id INTEGER REFERENCES ${INVOICES_TABLE} (id) ON DELETE SET NULL,
  subscription_id INTEGER REFERENCES ${SUBSCRIPTIONS_TABLE} (id) ON DELETE SET NULL,
  discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  used_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_coupon_usage_coupon_id ON ${COUPON_USAGE_TABLE} (coupon_id);
CREATE INDEX IF NOT EXISTS idx_coupon_usage_user_id ON ${COUPON_USAGE_TABLE} (user_id);

CREATE TABLE IF NOT EXISTS ${ENTITLEMENTS_TABLE} (
  id INTEGER PRIMARY KEY,
  plan_id INTEGER REFERENCES ${PLANS_TABLE} (id) ON DELETE CASCADE,
  user_id INTEGER,
  feature TEXT NOT NULL,
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  limit_value INTEGER CHECK (limit_value IS NULL OR limit_value >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (plan_id IS NOT NULL OR user_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_entitlements_plan_id ON ${ENTITLEMENTS_TABLE} (plan_id);
CREATE INDEX IF NOT EXISTS idx_entitlements_user_id ON ${ENTITLEMENTS_TABLE} (user_id);
CREATE INDEX IF NOT EXISTS idx_entitlements_feature ON ${ENTITLEMENTS_TABLE} (feature);

CREATE TABLE IF NOT EXISTS ${SUBSCRIPTION_EVENTS_TABLE} (
  id INTEGER PRIMARY KEY,
  subscription_id INTEGER NOT NULL REFERENCES ${SUBSCRIPTIONS_TABLE} (id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  reason TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subscription_events_subscription
  ON ${SUBSCRIPTION_EVENTS_TABLE} (subscription_id, id);

CREATE TABLE IF NOT EXISTS ${BILLING_CONFIG_TABLE} (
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
CREATE INDEX IF NOT EXISTS idx_config_category ON ${BILLING_CONFIG_TABLE} (category);
`;

/** Defaults used only when the corresponding `config` row is absent. */
export const DEFAULT_BASE_CURRENCY = 'USD';
export const DEFAULT_EXCHANGE_RATES: Readonly<Record<string, number>> = { USD: 1 };

/* -------------------------------------------------------------------------- */
/* Public types                                                               */
/* -------------------------------------------------------------------------- */

export type PlanTier = 'free' | 'premium';
export type SubscriptionStatus =
  | 'pending'
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'expired';
export type PriceSource = 'plan_price' | 'converted_base';

export interface Plan {
  readonly id: number;
  readonly code: string;
  readonly nameEn: string;
  readonly nameFa: string;
  readonly descriptionEn: string | null;
  readonly descriptionFa: string | null;
  readonly tier: PlanTier;
  readonly features: readonly string[];
  readonly trialDays: number;
  readonly isActive: boolean;
  readonly sortOrder: number;
}

export interface PlanPrice {
  readonly id: number;
  readonly planId: number;
  readonly currency: string;
  readonly interval: BillingInterval;
  readonly amountCents: number;
  readonly countryCode: string;
  readonly isActive: boolean;
}

export interface EntitlementRule {
  readonly feature: string;
  readonly isEnabled: boolean;
  readonly limitValue: number | null;
}

export interface PlanPricing {
  readonly plan: Plan;
  readonly prices: readonly PlanPrice[];
  readonly entitlements: readonly EntitlementRule[];
}

export interface Subscription {
  readonly id: number;
  readonly userId: number;
  readonly planId: number;
  readonly planCode: string | null;
  readonly planNameEn: string | null;
  readonly planNameFa: string | null;
  readonly status: SubscriptionStatus;
  readonly interval: BillingInterval;
  readonly currency: string;
  readonly amountCents: number;
  readonly provider: string;
  readonly providerCustomerId: string | null;
  readonly providerSubscriptionId: string | null;
  readonly startedAt: string | null;
  readonly currentPeriodStart: string | null;
  readonly currentPeriodEnd: string | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly canceledAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SubscriptionEvent {
  readonly id: number;
  readonly subscriptionId: number;
  readonly userId: number;
  readonly fromStatus: SubscriptionStatus | null;
  readonly toStatus: SubscriptionStatus;
  readonly reason: string;
  readonly metadata: Record<string, unknown>;
  readonly createdAt: string;
}

export interface InvoiceRecord {
  readonly id: number;
  readonly userId: number;
  readonly subscriptionId: number | null;
  readonly couponId: number | null;
  readonly number: string;
  /** Final amount charged, in minor units of `currency` (after discount). */
  readonly amountCents: number;
  readonly discountCents: number;
  /** Pre-discount price (`amountCents + discountCents`). */
  readonly subtotalCents: number;
  readonly currency: string;
  readonly status: 'draft' | 'open' | 'paid' | 'void' | 'unpaid';
  readonly provider: string;
  readonly providerInvoiceId: string | null;
  readonly issuedAt: string;
  readonly paidAt: string | null;
  readonly createdAt: string;
  readonly planId: number | null;
  readonly planCode: string | null;
  readonly planNameEn: string | null;
  readonly planNameFa: string | null;
  readonly interval: BillingInterval | null;
  readonly subscriptionStatus: SubscriptionStatus | null;
}

export interface BillingConfig {
  readonly baseCurrency: string;
  readonly defaultCurrency: string;
  readonly supportedCurrencies: readonly string[];
  readonly exchangeRates: Readonly<Record<string, number>>;
}

export interface PriceResolutionOptions {
  readonly interval?: BillingInterval;
  readonly currency?: string;
  readonly countryCode?: string | null;
}

export interface ResolvedPrice {
  readonly planId: number;
  readonly planCode: string;
  readonly interval: BillingInterval;
  readonly currency: string;
  readonly amountCents: number;
  readonly source: PriceSource;
  readonly countryCode: string | null;
  readonly baseCurrency: string | null;
  readonly exchangeRate: number | null;
}

export interface PurchasePlanInput {
  readonly planCode: string;
  readonly interval?: BillingInterval;
  readonly currency?: string;
  readonly countryCode?: string | null;
  readonly couponCode?: string | null;
  readonly provider?: string;
  /** Start the plan's trial instead of billing immediately (when it has one). */
  readonly startTrial?: boolean;
  readonly metadata?: Record<string, unknown>;
}

export interface CouponAdjustment {
  readonly couponId: number;
  readonly code: string;
  readonly discountCents: number;
  readonly subtotalCents: number;
  readonly totalCents: number;
}

export interface PurchaseResult {
  readonly subscription: Subscription;
  readonly invoice: InvoiceRecord;
  readonly plan: Plan;
  readonly price: ResolvedPrice;
  readonly coupon: CouponAdjustment | null;
}

export interface RenewalResult {
  readonly subscription: Subscription;
  readonly invoice: InvoiceRecord;
}

export interface ExpiryTransition {
  readonly subscriptionId: number;
  readonly userId: number;
  readonly fromStatus: SubscriptionStatus;
  readonly toStatus: SubscriptionStatus;
  readonly at: string;
}

export interface CancelOptions {
  readonly at?: Date;
  readonly immediate?: boolean;
  readonly reason?: string;
}

export interface BillingRepositoryOptions {
  readonly now?: () => Date;
  readonly providers?: Readonly<Record<string, PaymentProvider>>;
  readonly autoSchema?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function num(value: unknown): number {
  return Number(value);
}

function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((entry) => String(entry)) : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toIso(value: Date): string {
  return value.toISOString();
}

function parseIso(value: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

/** Adds calendar months (or 12 months for annual) in UTC, clamping month-end. */
export function addBillingInterval(isoStart: string, interval: BillingInterval): string {
  const start = new Date(isoStart);
  if (Number.isNaN(start.getTime())) {
    throw new BillingError('INVALID_INPUT', `Invalid date: ${isoStart}`);
  }
  const months = interval === 'annual' ? 12 : 1;
  const day = start.getUTCDate();
  const target = new Date(
    Date.UTC(
      start.getUTCFullYear(),
      start.getUTCMonth() + months,
      1,
      start.getUTCHours(),
      start.getUTCMinutes(),
      start.getUTCSeconds(),
      start.getUTCMilliseconds(),
    ),
  );
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.toISOString();
}

function isBillingInterval(value: unknown): value is BillingInterval {
  return value === 'monthly' || value === 'annual';
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

export class BillingRepository {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private readonly providers: Record<string, PaymentProvider>;

  constructor(db: DatabaseSync, options: BillingRepositoryOptions = {}) {
    this.db = db;
    this.clock = options.now ?? (() => new Date());
    const registered: Record<string, PaymentProvider> = {
      local: new LocalPaymentProvider(),
    };
    if (options.providers) {
      for (const [name, provider] of Object.entries(options.providers)) {
        registered[name] = provider;
      }
    }
    this.providers = registered;
    if (options.autoSchema !== false) {
      this.ensureSchema();
    }
  }

  /** Creates every billing table and index if missing. Idempotent. */
  ensureSchema(): void {
    this.db.exec(BILLING_DDL);
  }

  private tableExists(name: string): boolean {
    const row = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) as Row | undefined;
    return row !== undefined;
  }

  /* ------------------------------ Configuration ------------------------- */

  /** Raw value of a `config` key, or null when absent. */
  getConfigValue(key: string): string | null {
    if (!this.tableExists(BILLING_CONFIG_TABLE)) return null;
    const row = this.db
      .prepare(`SELECT value FROM ${BILLING_CONFIG_TABLE} WHERE key = ?`)
      .get(key) as Row | undefined;
    return row === undefined ? null : str(row.value);
  }

  /** Inserts or updates a `config` row (used by admin settings and tests). */
  setConfigValue(
    key: string,
    value: unknown,
    valueType: 'string' | 'number' | 'boolean' | 'json' = 'string',
  ): void {
    const raw =
      valueType === 'json'
        ? typeof value === 'string'
          ? value
          : JSON.stringify(value)
        : String(value);
    const nowIso = toIso(this.clock());
    this.db
      .prepare(
        `INSERT INTO ${BILLING_CONFIG_TABLE} (key, value, value_type, category, updated_at)
         VALUES (?, ?, ?, 'billing', ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           value_type = excluded.value_type,
           updated_at = excluded.updated_at`,
      )
      .run(key, raw, valueType, nowIso);
  }

  /**
   * Reads the live billing configuration. `base_currency` decides which
   * currency static exchange rates and missing-price conversions are relative
   * to; changing the config row takes effect on the next call.
   */
  getBillingConfig(): BillingConfig {
    const rawBase = this.getConfigValue('base_currency');
    let baseCurrency = DEFAULT_BASE_CURRENCY;
    if (rawBase !== null) {
      try {
        baseCurrency = normalizeCurrency(rawBase);
      } catch {
        baseCurrency = DEFAULT_BASE_CURRENCY;
      }
    }

    let exchangeRates: Record<string, number> = { ...DEFAULT_EXCHANGE_RATES };
    const rawRates = this.getConfigValue('exchange_rates');
    if (rawRates !== null) {
      try {
        const parsed = JSON.parse(rawRates) as Record<string, unknown>;
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const rates: Record<string, number> = {};
          for (const [currency, rate] of Object.entries(parsed)) {
            if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
              rates[currency.toUpperCase()] = rate;
            }
          }
          if (Object.keys(rates).length > 0) exchangeRates = rates;
        }
      } catch {
        // Keep defaults when the configured table is unreadable.
      }
    }

    let defaultCurrency = baseCurrency;
    const rawDefault = this.getConfigValue('default_currency');
    if (rawDefault !== null) {
      try {
        defaultCurrency = normalizeCurrency(rawDefault);
      } catch {
        defaultCurrency = baseCurrency;
      }
    }

    let supportedCurrencies: string[] = Object.keys(exchangeRates);
    const rawSupported = this.getConfigValue('supported_currencies');
    if (rawSupported !== null) {
      try {
        const parsed = JSON.parse(rawSupported);
        if (Array.isArray(parsed)) {
          const list = parsed
            .map((entry) => String(entry).toUpperCase())
            .filter((entry) => /^[A-Z]{3}$/.test(entry));
          if (list.length > 0) supportedCurrencies = [...new Set(list)];
        }
      } catch {
        // Keep the exchange-rate key list.
      }
    }

    return {
      baseCurrency,
      defaultCurrency,
      supportedCurrencies,
      exchangeRates,
    };
  }

  /* ---------------------------------- Plans ----------------------------- */

  private mapPlan(row: Row): Plan {
    return {
      id: num(row.id),
      code: str(row.code),
      nameEn: str(row.name_en),
      nameFa: str(row.name_fa),
      descriptionEn: nullableStr(row.description_en),
      descriptionFa: nullableStr(row.description_fa),
      tier: str(row.tier) === 'premium' ? 'premium' : 'free',
      features: parseStringArray(row.features),
      trialDays: num(row.trial_days),
      isActive: num(row.is_active) === 1,
      sortOrder: num(row.sort_order),
    };
  }

  listPlans(options: { includeInactive?: boolean } = {}): Plan[] {
    const where = options.includeInactive ? '' : 'WHERE is_active = 1';
    const rows = this.db
      .prepare(`SELECT * FROM ${PLANS_TABLE} ${where} ORDER BY sort_order ASC, id ASC`)
      .all() as Row[];
    return rows.map((row) => this.mapPlan(row));
  }

  getPlanById(planId: number): Plan | null {
    const row = this.db
      .prepare(`SELECT * FROM ${PLANS_TABLE} WHERE id = ?`)
      .get(planId) as Row | undefined;
    return row === undefined ? null : this.mapPlan(row);
  }

  getPlanByCode(code: string): Plan | null {
    const row = this.db
      .prepare(`SELECT * FROM ${PLANS_TABLE} WHERE code = ?`)
      .get(code.trim()) as Row | undefined;
    return row === undefined ? null : this.mapPlan(row);
  }

  private mapPrice(row: Row): PlanPrice {
    return {
      id: num(row.id),
      planId: num(row.plan_id),
      currency: str(row.currency).toUpperCase(),
      interval: str(row.interval) === 'annual' ? 'annual' : 'monthly',
      amountCents: num(row.amount_cents),
      countryCode: str(row.country_code),
      isActive: num(row.is_active) === 1,
    };
  }

  listPlanPrices(planId: number, options: { includeInactive?: boolean } = {}): PlanPrice[] {
    const where = options.includeInactive ? '' : 'AND is_active = 1';
    const rows = this.db
      .prepare(
        `SELECT * FROM ${PLAN_PRICES_TABLE}
          WHERE plan_id = ? ${where}
          ORDER BY interval ASC, currency ASC, country_code ASC`,
      )
      .all(planId) as Row[];
    return rows.map((row) => this.mapPrice(row));
  }

  private mapEntitlement(row: Row): EntitlementRule {
    return {
      feature: str(row.feature),
      isEnabled: num(row.is_enabled) === 1,
      limitValue: nullableNum(row.limit_value),
    };
  }

  getPlanEntitlements(planId: number): EntitlementRule[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${ENTITLEMENTS_TABLE}
          WHERE plan_id = ? AND user_id IS NULL
          ORDER BY feature ASC, id ASC`,
      )
      .all(planId) as Row[];
    return rows.map((row) => this.mapEntitlement(row));
  }

  /** Per-user overrides stored server-side (applied on top of the plan). */
  getUserEntitlements(userId: number): EntitlementRule[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${ENTITLEMENTS_TABLE}
          WHERE user_id = ?
          ORDER BY feature ASC, id ASC`,
      )
      .all(userId) as Row[];
    return rows.map((row) => this.mapEntitlement(row));
  }

  /** Creates or updates one plan entitlement rule. */
  setPlanEntitlement(
    planId: number,
    feature: string,
    rule: { isEnabled?: boolean; limitValue?: number | null },
  ): EntitlementRule {
    const plan = this.getPlanById(planId);
    if (!plan) throw new BillingError('PLAN_NOT_FOUND', `Plan ${planId} does not exist.`);
    const name = feature.trim();
    if (name.length === 0) {
      throw new BillingError('INVALID_INPUT', 'Entitlement feature name is required.');
    }

    const existing = this.db
      .prepare(
        `SELECT * FROM ${ENTITLEMENTS_TABLE}
          WHERE plan_id = ? AND user_id IS NULL AND feature = ?
          ORDER BY id ASC LIMIT 1`,
      )
      .get(planId, name) as Row | undefined;
    const nowIso = toIso(this.clock());
    const isEnabled = rule.isEnabled ?? (existing ? num(existing.is_enabled) === 1 : true);
    let limitValue: number | null;
    if (rule.limitValue !== undefined) {
      limitValue = rule.limitValue;
    } else {
      limitValue = existing ? nullableNum(existing.limit_value) : null;
    }
    if (limitValue !== null && (!Number.isInteger(limitValue) || limitValue < 0)) {
      throw new BillingError('INVALID_INPUT', 'Entitlement limit must be a non-negative integer.');
    }

    if (existing) {
      this.db
        .prepare(
          `UPDATE ${ENTITLEMENTS_TABLE}
              SET is_enabled = ?, limit_value = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(isEnabled ? 1 : 0, limitValue, nowIso, num(existing.id));
    } else {
      this.db
        .prepare(
          `INSERT INTO ${ENTITLEMENTS_TABLE}
             (plan_id, user_id, feature, is_enabled, limit_value, created_at, updated_at)
           VALUES (?, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(planId, name, isEnabled ? 1 : 0, limitValue, nowIso, nowIso);
    }
    return { feature: name, isEnabled, limitValue };
  }

  getPlanPricing(planCode: string): PlanPricing | null {
    const plan = this.getPlanByCode(planCode);
    if (!plan) return null;
    return {
      plan,
      prices: this.listPlanPrices(plan.id),
      entitlements: this.getPlanEntitlements(plan.id),
    };
  }

  /* ----------------------------- Price resolution ----------------------- */

  private pickPrice(
    rows: readonly PlanPrice[],
    countryCode: string | null,
  ): PlanPrice | null {
    if (rows.length === 0) return null;
    if (countryCode) {
      const exact = rows.find((row) => row.countryCode === countryCode);
      if (exact) return exact;
    }
    const wildcard = rows.find((row) => row.countryCode === '*');
    if (wildcard) return wildcard;
    return rows[0] ?? null;
  }

  /**
   * Resolves the price for a plan from `plan_prices`, preferring the plan's
   * own row for the requested country, then the wildcard row, then the only
   * regional row for that currency. When the requested currency has no stored
   * row, the base-currency price is converted with the configured static rate.
   */
  resolvePlanPrice(
    planOrCode: Plan | string,
    options: PriceResolutionOptions = {},
  ): ResolvedPrice {
    const plan = typeof planOrCode === 'string' ? this.getPlanByCode(planOrCode) : planOrCode;
    if (!plan) {
      throw new BillingError('PLAN_NOT_FOUND', 'Plan does not exist.');
    }

    const allPrices = this.listPlanPrices(plan.id);
    const interval: BillingInterval = options.interval ?? (
      allPrices.some((price) => price.interval === 'monthly') ? 'monthly' : 'annual'
    );
    if (!isBillingInterval(interval)) {
      throw new BillingError('INVALID_INPUT', `Invalid billing interval: ${String(interval)}`);
    }

    const intervalPrices = allPrices.filter((price) => price.interval === interval);
    if (intervalPrices.length === 0) {
      throw new BillingError(
        'INTERVAL_NOT_AVAILABLE',
        `Plan ${plan.code} has no active price for the ${interval} interval.`,
      );
    }

    const config = this.getBillingConfig();
    const rawCurrency = options.currency ?? config.defaultCurrency ?? config.baseCurrency;
    const currency = normalizeCurrency(rawCurrency);
    const countryCode = options.countryCode
      ? String(options.countryCode).trim().toUpperCase()
      : null;

    const currencyRows = intervalPrices.filter((price) => price.currency === currency);
    const stored = this.pickPrice(currencyRows, countryCode);
    if (stored) {
      return {
        planId: plan.id,
        planCode: plan.code,
        interval,
        currency,
        amountCents: stored.amountCents,
        source: 'plan_price',
        countryCode: stored.countryCode,
        baseCurrency: null,
        exchangeRate: null,
      };
    }

    // No stored price for this currency: convert from the base-currency price.
    const baseRows = intervalPrices.filter((price) => price.currency === config.baseCurrency);
    const basePrice = this.pickPrice(baseRows, countryCode);
    if (!basePrice) {
      throw new BillingError(
        'PRICE_NOT_FOUND',
        `Plan ${plan.code} has no ${interval} price in ${currency} or ${config.baseCurrency}.`,
      );
    }
    const rate = config.exchangeRates[currency];
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
      throw new BillingError(
        'CURRENCY_NOT_SUPPORTED',
        `Currency ${currency} is not priced and has no static exchange rate.`,
      );
    }
    const amountCents = convertFromBase(
      basePrice.amountCents,
      config.baseCurrency,
      currency,
      config.exchangeRates,
    );
    return {
      planId: plan.id,
      planCode: plan.code,
      interval,
      currency,
      amountCents,
      source: 'converted_base',
      countryCode: basePrice.countryCode,
      baseCurrency: config.baseCurrency,
      exchangeRate: rate,
    };
  }

  /* ------------------------------ Subscriptions ------------------------- */

  private mapSubscription(row: Row): Subscription {
    return {
      id: num(row.id),
      userId: num(row.user_id),
      planId: num(row.plan_id),
      planCode: nullableStr(row.plan_code),
      planNameEn: nullableStr(row.plan_name_en),
      planNameFa: nullableStr(row.plan_name_fa),
      status: str(row.status) as SubscriptionStatus,
      interval: str(row.interval) === 'annual' ? 'annual' : 'monthly',
      currency: str(row.currency).toUpperCase(),
      amountCents: num(row.amount_cents),
      provider: str(row.provider),
      providerCustomerId: nullableStr(row.provider_customer_id),
      providerSubscriptionId: nullableStr(row.provider_subscription_id),
      startedAt: nullableStr(row.started_at),
      currentPeriodStart: nullableStr(row.current_period_start),
      currentPeriodEnd: nullableStr(row.current_period_end),
      cancelAtPeriodEnd: num(row.cancel_at_period_end) === 1,
      canceledAt: nullableStr(row.canceled_at),
      createdAt: str(row.created_at),
      updatedAt: str(row.updated_at),
    };
  }

  private readonly subscriptionSelect = `
    SELECT s.*, p.code AS plan_code, p.name_en AS plan_name_en, p.name_fa AS plan_name_fa
      FROM ${SUBSCRIPTIONS_TABLE} s
      LEFT JOIN ${PLANS_TABLE} p ON p.id = s.plan_id
  `;

  getSubscription(subscriptionId: number): Subscription | null {
    const row = this.db
      .prepare(`${this.subscriptionSelect} WHERE s.id = ?`)
      .get(subscriptionId) as Row | undefined;
    return row === undefined ? null : this.mapSubscription(row);
  }

  listSubscriptions(userId: number): Subscription[] {
    const rows = this.db
      .prepare(
        `${this.subscriptionSelect}
          WHERE s.user_id = ?
          ORDER BY s.created_at DESC, s.id DESC`,
      )
      .all(userId) as Row[];
    return rows.map((row) => this.mapSubscription(row));
  }

  /**
   * Current (non-expired) active or trialing subscription for a user, if any.
   * Does not mutate rows; call {@link syncExpirations} to persist expiry.
   */
  getCurrentSubscription(userId: number, at: Date = this.clock()): Subscription | null {
    const atIso = toIso(at);
    const row = this.db
      .prepare(
        `${this.subscriptionSelect}
          WHERE s.user_id = ?
            AND s.status IN ('active', 'trialing')
            AND (s.current_period_end IS NULL OR s.current_period_end > ?)
          ORDER BY s.current_period_end DESC, s.id DESC
          LIMIT 1`,
      )
      .get(userId, atIso) as Row | undefined;
    return row === undefined ? null : this.mapSubscription(row);
  }

  private insertSubscriptionEvent(input: {
    subscriptionId: number;
    userId: number;
    fromStatus: SubscriptionStatus | null;
    toStatus: SubscriptionStatus;
    reason: string;
    metadata?: Record<string, unknown>;
    at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO ${SUBSCRIPTION_EVENTS_TABLE}
           (subscription_id, user_id, from_status, to_status, reason, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.subscriptionId,
        input.userId,
        input.fromStatus,
        input.toStatus,
        input.reason,
        JSON.stringify(input.metadata ?? {}),
        input.at,
      );
  }

  listSubscriptionEvents(subscriptionId: number): SubscriptionEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${SUBSCRIPTION_EVENTS_TABLE}
          WHERE subscription_id = ?
          ORDER BY id ASC`,
      )
      .all(subscriptionId) as Row[];
    return rows.map((row) => ({
      id: num(row.id),
      subscriptionId: num(row.subscription_id),
      userId: num(row.user_id),
      fromStatus: nullableStr(row.from_status) as SubscriptionStatus | null,
      toStatus: str(row.to_status) as SubscriptionStatus,
      reason: str(row.reason),
      metadata: parseJsonObject(row.metadata),
      createdAt: str(row.created_at),
    }));
  }

  /* -------------------------------- Invoices ---------------------------- */

  private readonly invoiceSelect = `
    SELECT i.*,
           s.plan_id AS s_plan_id,
           s.interval AS s_interval,
           s.status AS s_status,
           p.code AS plan_code,
           p.name_en AS plan_name_en,
           p.name_fa AS plan_name_fa
      FROM ${INVOICES_TABLE} i
      LEFT JOIN ${SUBSCRIPTIONS_TABLE} s ON s.id = i.subscription_id
      LEFT JOIN ${PLANS_TABLE} p ON p.id = s.plan_id
  `;

  private mapInvoice(row: Row): InvoiceRecord {
    const amountCents = num(row.amount_cents);
    const discountCents = num(row.discount_cents);
    const rawInterval = nullableStr(row.s_interval);
    return {
      id: num(row.id),
      userId: num(row.user_id),
      subscriptionId: nullableNum(row.subscription_id),
      couponId: nullableNum(row.coupon_id),
      number: str(row.number),
      amountCents,
      discountCents,
      subtotalCents: amountCents + discountCents,
      currency: str(row.currency).toUpperCase(),
      status: str(row.status) as InvoiceRecord['status'],
      provider: str(row.provider),
      providerInvoiceId: nullableStr(row.provider_invoice_id),
      issuedAt: str(row.issued_at),
      paidAt: nullableStr(row.paid_at),
      createdAt: str(row.created_at),
      planId: nullableNum(row.s_plan_id),
      planCode: nullableStr(row.plan_code),
      planNameEn: nullableStr(row.plan_name_en),
      planNameFa: nullableStr(row.plan_name_fa),
      interval: rawInterval === 'annual' || rawInterval === 'monthly' ? rawInterval : null,
      subscriptionStatus: nullableStr(row.s_status) as SubscriptionStatus | null,
    };
  }

  getInvoice(invoiceId: number): InvoiceRecord | null {
    const row = this.db
      .prepare(`${this.invoiceSelect} WHERE i.id = ?`)
      .get(invoiceId) as Row | undefined;
    return row === undefined ? null : this.mapInvoice(row);
  }

  /** Invoice history for one user, newest first. */
  listInvoices(userId: number): InvoiceRecord[] {
    const rows = this.db
      .prepare(
        `${this.invoiceSelect}
          WHERE i.user_id = ?
          ORDER BY i.issued_at DESC, i.id DESC`,
      )
      .all(userId) as Row[];
    return rows.map((row) => this.mapInvoice(row));
  }

  /** Alias for {@link listInvoices}: the user's billing history. */
  billingHistory(userId: number): InvoiceRecord[] {
    return this.listInvoices(userId);
  }

  /* --------------------------------- Coupons ---------------------------- */

  private evaluateCoupon(input: {
    code: string;
    userId: number;
    planId: number;
    amountCents: number;
    currency: string;
    at: string;
  }): CouponAdjustment {
    const row = this.db
      .prepare(`SELECT * FROM ${COUPONS_TABLE} WHERE upper(code) = upper(?)`)
      .get(input.code.trim()) as Row | undefined;
    if (!row) {
      throw new BillingError('COUPON_NOT_FOUND', `Coupon ${input.code} does not exist.`);
    }
    if (num(row.is_active) !== 1) {
      throw new BillingError('COUPON_INVALID', `Coupon ${input.code} is not active.`);
    }
    const startsAt = nullableStr(row.starts_at);
    const expiresAt = nullableStr(row.expires_at);
    if (startsAt && input.at < startsAt) {
      throw new BillingError('COUPON_INVALID', `Coupon ${input.code} is not valid yet.`);
    }
    if (expiresAt && input.at > expiresAt) {
      throw new BillingError('COUPON_EXPIRED', `Coupon ${input.code} has expired.`);
    }
    const appliesToPlanId = nullableNum(row.applies_to_plan_id);
    if (appliesToPlanId !== null && appliesToPlanId !== input.planId) {
      throw new BillingError(
        'COUPON_NOT_APPLICABLE',
        `Coupon ${input.code} does not apply to this plan.`,
      );
    }
    const couponCurrency = nullableStr(row.currency);
    if (couponCurrency !== null && couponCurrency.toUpperCase() !== input.currency) {
      throw new BillingError(
        'COUPON_NOT_APPLICABLE',
        `Coupon ${input.code} is only valid in ${couponCurrency}.`,
      );
    }
    if (input.amountCents < num(row.min_amount_cents)) {
      throw new BillingError(
        'COUPON_NOT_APPLICABLE',
        `Coupon ${input.code} requires a minimum order amount.`,
      );
    }
    const maxRedemptions = nullableNum(row.max_redemptions);
    if (maxRedemptions !== null && num(row.redemption_count) >= maxRedemptions) {
      throw new BillingError('COUPON_LIMIT_REACHED', `Coupon ${input.code} is fully redeemed.`);
    }
    const usage = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM ${COUPON_USAGE_TABLE}
          WHERE coupon_id = ? AND user_id = ?`,
      )
      .get(num(row.id), input.userId) as Row;
    if (num(usage.n) >= num(row.per_user_limit)) {
      throw new BillingError(
        'COUPON_LIMIT_REACHED',
        `Coupon ${input.code} was already used by this account.`,
      );
    }

    const discountType = str(row.discount_type);
    const discountValue = num(row.discount_value);
    let discountCents: number;
    if (discountType === 'percent') {
      discountCents = Math.round((input.amountCents * discountValue) / 100);
    } else {
      discountCents = Math.min(input.amountCents, discountValue);
    }
    discountCents = Math.max(0, Math.min(input.amountCents, discountCents));
    return {
      couponId: num(row.id),
      code: str(row.code),
      discountCents,
      subtotalCents: input.amountCents,
      totalCents: input.amountCents - discountCents,
    };
  }

  /* --------------------------------- Purchase --------------------------- */

  private assertUserExists(userId: number): void {
    if (!Number.isInteger(userId) || userId <= 0) {
      throw new BillingError('INVALID_INPUT', 'A positive integer user id is required.');
    }
    if (!this.tableExists('users')) return;
    const row = this.db
      .prepare('SELECT id FROM users WHERE id = ?')
      .get(userId) as Row | undefined;
    if (!row) {
      throw new BillingError('USER_NOT_FOUND', `User ${userId} does not exist.`);
    }
  }

  private nextInvoiceNumber(subscriptionId: number): string {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM ${INVOICES_TABLE} WHERE subscription_id = ?`)
      .get(subscriptionId) as Row;
    const sequence = num(row.n) + 1;
    return `INV-${String(subscriptionId).padStart(6, '0')}-${String(sequence).padStart(4, '0')}`;
  }

  /**
   * Purchases a plan for a user: charges through the registered payment
   * adapter, creates an active (or trialing) subscription, issues a paid
   * invoice, records the lifecycle event and applies an optional coupon.
   * Any active subscription for a different plan is superseded atomically.
   */
  purchasePlan(userId: number, input: PurchasePlanInput): PurchaseResult {
    this.assertUserExists(userId);
    if (!input || typeof input.planCode !== 'string' || input.planCode.trim() === '') {
      throw new BillingError('INVALID_INPUT', 'A plan code is required.');
    }

    const plan = this.getPlanByCode(input.planCode);
    if (!plan) {
      throw new BillingError('PLAN_NOT_FOUND', `Plan ${input.planCode} does not exist.`);
    }
    if (!plan.isActive) {
      throw new BillingError('PLAN_INACTIVE', `Plan ${plan.code} is not available.`);
    }

    const price = this.resolvePlanPrice(plan, {
      interval: input.interval,
      currency: input.currency,
      countryCode: input.countryCode ?? null,
    });

    const now = this.clock();
    const nowIso = toIso(now);

    const existing = this.getCurrentSubscription(userId, now);
    if (existing && existing.planId === plan.id) {
      throw new BillingError(
        'ALREADY_SUBSCRIBED',
        `User ${userId} already has an active ${plan.code} subscription.`,
      );
    }

    const providerName = input.provider ?? 'local';
    const provider = this.providers[providerName];
    if (!provider) {
      throw new BillingError('UNKNOWN_PROVIDER', `Unknown payment provider: ${providerName}`);
    }

    const useTrial = input.startTrial === true && plan.trialDays > 0;
    let amountCents = price.amountCents;
    let coupon: CouponAdjustment | null = null;
    if (!useTrial && input.couponCode) {
      coupon = this.evaluateCoupon({
        code: input.couponCode,
        userId,
        planId: plan.id,
        amountCents,
        currency: price.currency,
        at: nowIso,
      });
      amountCents = coupon.totalCents;
    }

    const status: SubscriptionStatus = useTrial ? 'trialing' : 'active';
    const periodEnd = useTrial
      ? addDays(now, plan.trialDays).toISOString()
      : addBillingInterval(nowIso, price.interval);

    const chargeAmount = useTrial ? 0 : amountCents;
    const payment = provider.charge({
      userId,
      planCode: plan.code,
      interval: price.interval,
      amountCents: chargeAmount,
      currency: price.currency,
      idempotencyKey: `${userId}:${plan.code}:${price.interval}:${nowIso}`,
      now: nowIso,
    });
    if (payment.status !== 'succeeded') {
      throw new BillingError(
        'PAYMENT_FAILED',
        payment.failureReason ?? 'The payment provider declined the charge.',
      );
    }

    const ids = withSavepoint(this.db, () => {
      // Supersede any other current subscription for this user.
      if (existing) {
        this.db
          .prepare(
            `UPDATE ${SUBSCRIPTIONS_TABLE}
                SET status = 'canceled', cancel_at_period_end = 1,
                    canceled_at = ?, updated_at = ?
              WHERE id = ?`,
          )
          .run(nowIso, nowIso, existing.id);
        this.insertSubscriptionEvent({
          subscriptionId: existing.id,
          userId,
          fromStatus: existing.status,
          toStatus: 'canceled',
          reason: 'superseded',
          metadata: { replacedByPlanCode: plan.code },
          at: nowIso,
        });
      }

      const inserted = this.db
        .prepare(
          `INSERT INTO ${SUBSCRIPTIONS_TABLE}
             (user_id, plan_id, status, interval, currency, amount_cents, provider,
              provider_customer_id, provider_subscription_id, started_at,
              current_period_start, current_period_end, cancel_at_period_end,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          userId,
          plan.id,
          status,
          price.interval,
          price.currency,
          chargeAmount,
          provider.name,
          payment.providerCustomerId,
          payment.providerSubscriptionId,
          nowIso,
          nowIso,
          periodEnd,
          nowIso,
          nowIso,
        );
      const subscriptionId = Number(inserted.lastInsertRowid);
      const invoiceNumber = this.nextInvoiceNumber(subscriptionId);

      const invoiceInsert = this.db
        .prepare(
          `INSERT INTO ${INVOICES_TABLE}
             (user_id, subscription_id, coupon_id, number, amount_cents,
              discount_cents, currency, status, provider, provider_invoice_id,
              issued_at, paid_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?, ?)`,
        )
        .run(
          userId,
          subscriptionId,
          coupon ? coupon.couponId : null,
          invoiceNumber,
          chargeAmount,
          coupon ? coupon.discountCents : 0,
          price.currency,
          provider.name,
          payment.providerTransactionId,
          nowIso,
          nowIso,
          nowIso,
        );
      const invoiceId = Number(invoiceInsert.lastInsertRowid);

      this.insertSubscriptionEvent({
        subscriptionId,
        userId,
        fromStatus: null,
        toStatus: status,
        reason: useTrial ? 'trial_started' : 'purchase',
        metadata: {
          planCode: plan.code,
          interval: price.interval,
          currency: price.currency,
          amountCents: chargeAmount,
          invoiceId,
          ...(input.metadata ?? {}),
        },
        at: nowIso,
      });

      if (coupon) {
        this.db
          .prepare(
            `INSERT INTO ${COUPON_USAGE_TABLE}
               (coupon_id, user_id, invoice_id, subscription_id, discount_cents, used_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            coupon.couponId,
            userId,
            invoiceId,
            subscriptionId,
            coupon.discountCents,
            nowIso,
          );
        this.db
          .prepare(
            `UPDATE ${COUPONS_TABLE}
                SET redemption_count = redemption_count + 1, updated_at = ?
              WHERE id = ?`,
          )
          .run(nowIso, coupon.couponId);
      }

      return { subscriptionId, invoiceId };
    });

    const subscription = this.getSubscription(ids.subscriptionId);
    const invoice = this.getInvoice(ids.invoiceId);
    if (!subscription || !invoice) {
      throw new BillingError('INVALID_INPUT', 'Purchase did not persist correctly.');
    }
    return { subscription, invoice, plan, price, coupon };
  }

  /* --------------------------------- Renewal ---------------------------- */

  /**
   * Renews a subscription: charges the stored recurring amount, extends the
   * current period by one interval from its existing end (or from now when
   * the subscription already lapsed), issues a new paid invoice and records
   * the transition. Subscriptions that are canceled or scheduled to cancel at
   * period end cannot be renewed.
   */
  renewSubscription(
    subscriptionId: number,
    options: { at?: Date; provider?: string } = {},
  ): RenewalResult {
    const subscription = this.getSubscription(subscriptionId);
    if (!subscription) {
      throw new BillingError(
        'SUBSCRIPTION_NOT_FOUND',
        `Subscription ${subscriptionId} does not exist.`,
      );
    }
    if (subscription.status === 'canceled' || subscription.cancelAtPeriodEnd) {
      throw new BillingError(
        'RENEWAL_BLOCKED',
        'Cancellation stops future renewals for this subscription.',
      );
    }

    const plan = this.getPlanById(subscription.planId);
    if (!plan) {
      throw new BillingError('PLAN_NOT_FOUND', `Plan ${subscription.planId} does not exist.`);
    }
    if (!plan.isActive) {
      throw new BillingError('PLAN_INACTIVE', `Plan ${plan.code} is not available.`);
    }

    const at = options.at ?? this.clock();
    const atIso = toIso(at);
    const currentEnd = parseIso(subscription.currentPeriodEnd);
    const ongoing =
      (subscription.status === 'active' || subscription.status === 'trialing') &&
      currentEnd !== null &&
      currentEnd.getTime() > at.getTime();
    const periodStart = ongoing && currentEnd ? currentEnd.toISOString() : atIso;
    const periodEnd = addBillingInterval(periodStart, subscription.interval);

    const providerName = options.provider ?? subscription.provider;
    const provider = this.providers[providerName];
    if (!provider) {
      throw new BillingError('UNKNOWN_PROVIDER', `Unknown payment provider: ${providerName}`);
    }

    const payment = provider.charge({
      userId: subscription.userId,
      planCode: plan.code,
      interval: subscription.interval,
      amountCents: subscription.amountCents,
      currency: subscription.currency,
      idempotencyKey: `renew:${subscription.id}:${periodStart}`,
      now: atIso,
    });
    if (payment.status !== 'succeeded') {
      throw new BillingError(
        'PAYMENT_FAILED',
        payment.failureReason ?? 'The payment provider declined the renewal.',
      );
    }

    const result = withSavepoint(this.db, () => {
      this.db
        .prepare(
          `UPDATE ${SUBSCRIPTIONS_TABLE}
              SET status = 'active',
                  current_period_start = ?,
                  current_period_end = ?,
                  provider = ?,
                  provider_customer_id = ?,
                  provider_subscription_id = ?,
                  updated_at = ?
            WHERE id = ?`,
        )
        .run(
          periodStart,
          periodEnd,
          provider.name,
          payment.providerCustomerId,
          payment.providerSubscriptionId,
          atIso,
          subscription.id,
        );

      const invoiceNumber = this.nextInvoiceNumber(subscription.id);
      const invoiceInsert = this.db
        .prepare(
          `INSERT INTO ${INVOICES_TABLE}
             (user_id, subscription_id, coupon_id, number, amount_cents,
              discount_cents, currency, status, provider, provider_invoice_id,
              issued_at, paid_at, created_at)
           VALUES (?, ?, NULL, ?, ?, 0, ?, 'paid', ?, ?, ?, ?, ?)`,
        )
        .run(
          subscription.userId,
          subscription.id,
          invoiceNumber,
          subscription.amountCents,
          subscription.currency,
          provider.name,
          payment.providerTransactionId,
          atIso,
          atIso,
          atIso,
        );
      const invoiceId = Number(invoiceInsert.lastInsertRowid);

      this.insertSubscriptionEvent({
        subscriptionId: subscription.id,
        userId: subscription.userId,
        fromStatus: subscription.status,
        toStatus: 'active',
        reason: subscription.status === 'active' ? 'renewal' : 'renewal_reactivated',
        metadata: {
          periodStart,
          periodEnd,
          invoiceId,
          amountCents: subscription.amountCents,
          currency: subscription.currency,
        },
        at: atIso,
      });

      return { invoiceId };
    });

    const updated = this.getSubscription(subscription.id);
    const invoice = this.getInvoice(result.invoiceId);
    if (!updated || !invoice) {
      throw new BillingError('INVALID_INPUT', 'Renewal did not persist correctly.');
    }
    return { subscription: updated, invoice };
  }

  /* ------------------------------- Cancellation ------------------------- */

  /**
   * Cancels a subscription. By default cancellation takes effect at the end
   * of the paid period (`cancel_at_period_end = 1`) and immediately blocks
   * future renewals while access continues until expiry. `immediate: true`
   * withdraws access now. Every call records a lifecycle event.
   */
  cancelSubscription(subscriptionId: number, options: CancelOptions = {}): Subscription {
    const subscription = this.getSubscription(subscriptionId);
    if (!subscription) {
      throw new BillingError(
        'SUBSCRIPTION_NOT_FOUND',
        `Subscription ${subscriptionId} does not exist.`,
      );
    }
    if (subscription.status === 'canceled') {
      return subscription;
    }

    const atIso = toIso(options.at ?? this.clock());
    const immediate =
      options.immediate === true ||
      subscription.status === 'pending' ||
      subscription.status === 'expired';

    withSavepoint(this.db, () => {
      if (immediate) {
        this.db
          .prepare(
            `UPDATE ${SUBSCRIPTIONS_TABLE}
                SET status = 'canceled',
                    cancel_at_period_end = 1,
                    canceled_at = ?,
                    current_period_end = CASE
                      WHEN current_period_end IS NULL OR current_period_end > ? THEN ?
                      ELSE current_period_end
                    END,
                    updated_at = ?
              WHERE id = ?`,
          )
          .run(atIso, atIso, atIso, atIso, subscription.id);
        this.insertSubscriptionEvent({
          subscriptionId: subscription.id,
          userId: subscription.userId,
          fromStatus: subscription.status,
          toStatus: 'canceled',
          reason: options.reason ?? 'canceled_immediately',
          metadata: { immediate: true },
          at: atIso,
        });
      } else {
        this.db
          .prepare(
            `UPDATE ${SUBSCRIPTIONS_TABLE}
                SET cancel_at_period_end = 1, updated_at = ?
              WHERE id = ?`,
          )
          .run(atIso, subscription.id);
        this.insertSubscriptionEvent({
          subscriptionId: subscription.id,
          userId: subscription.userId,
          fromStatus: subscription.status,
          toStatus: subscription.status,
          reason: options.reason ?? 'cancel_scheduled',
          metadata: {
            cancelAtPeriodEnd: true,
            currentPeriodEnd: subscription.currentPeriodEnd,
          },
          at: atIso,
        });
      }
    });

    const updated = this.getSubscription(subscription.id);
    if (!updated) {
      throw new BillingError('INVALID_INPUT', 'Cancellation did not persist correctly.');
    }
    return updated;
  }

  /* ------------------------------- Expiry ------------------------------- */

  /**
   * Transitions every lapsed active/trialing/past_due subscription whose
   * period ended at or before `at` to `canceled` (when cancellation was
   * requested) or `expired`. Each transition is logged in
   * `subscription_events`. Idempotent: a second call finds nothing to do.
   */
  syncExpirations(at: Date = this.clock()): ExpiryTransition[] {
    const atIso = toIso(at);
    const due = this.db
      .prepare(
        `SELECT * FROM ${SUBSCRIPTIONS_TABLE}
          WHERE status IN ('active', 'trialing', 'past_due')
            AND current_period_end IS NOT NULL
            AND current_period_end <= ?
          ORDER BY id ASC`,
      )
      .all(atIso) as Row[];
    if (due.length === 0) return [];

    const transitions: ExpiryTransition[] = [];
    withSavepoint(this.db, () => {
      for (const row of due) {
        const subscriptionId = num(row.id);
        const userId = num(row.user_id);
        const fromStatus = str(row.status) as SubscriptionStatus;
        const cancelAtPeriodEnd = num(row.cancel_at_period_end) === 1;
        const toStatus: SubscriptionStatus = cancelAtPeriodEnd ? 'canceled' : 'expired';
        const periodEnd = nullableStr(row.current_period_end);

        this.db
          .prepare(
            `UPDATE ${SUBSCRIPTIONS_TABLE}
                SET status = ?,
                    canceled_at = CASE WHEN ? = 'canceled' THEN ? ELSE canceled_at END,
                    updated_at = ?
              WHERE id = ?`,
          )
          .run(toStatus, toStatus, atIso, atIso, subscriptionId);

        this.insertSubscriptionEvent({
          subscriptionId,
          userId,
          fromStatus,
          toStatus,
          reason: cancelAtPeriodEnd ? 'canceled_at_period_end' : 'period_ended',
          metadata: { periodEnd },
          at: atIso,
        });

        transitions.push({
          subscriptionId,
          userId,
          fromStatus,
          toStatus,
          at: atIso,
        });
      }
    });
    return transitions;
  }
}
