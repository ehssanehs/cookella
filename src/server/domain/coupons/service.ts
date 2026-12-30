/**
 * Coupons and promotional codes (PRD sections 12, 27).
 *
 * A coupon is either a percentage discount (1-100) or a fixed discount in
 * minor currency units. It may be scoped to a single plan or to every plan,
 * optionally restricted to one currency, to a minimum order amount, to a
 * start/end validity window, to a global redemption cap and to a per-user
 * redemption cap (counted from `coupon_usage`).
 *
 * All discount arithmetic is done on integer minor units with `BigInt`
 * intermediates so a percentage discount never suffers from floating-point
 * drift (for example 1999 cents * 10% is always exactly 200 cents after
 * half-up rounding). Validation returns a discriminated result carrying a
 * specific rejection reason instead of throwing, so callers (checkout,
 * admin preview, API routes) can present precise feedback and tests can
 * assert on the reason code.
 *
 * `apply` validates, then in one savepoint persists the discounted amount on
 * the invoice (`amount_cents` = final total, `discount_cents` = discount,
 * `coupon_id` = coupon), records a `coupon_usage` row and increments the
 * coupon's `redemption_count`. Once `max_redemptions` is reached the coupon
 * rejects further use with `coupon_exhausted`.
 *
 * The service owns its SQL because it is self-contained on top of the
 * existing migration-0005 schema; it never opens its own connection and
 * accepts an open `node:sqlite` handle plus an injectable clock.
 */
import type { DatabaseSync } from 'node:sqlite';

import { BILLING_DDL } from '../../repositories/billing.repository.ts';
import { withSavepoint } from '../../repositories/sql-utils.ts';

/* -------------------------------------------------------------------------- */
/* Public types                                                               */
/* -------------------------------------------------------------------------- */

export type CouponDiscountType = 'percent' | 'fixed';

/** Raw coupon row mapped to a domain object. */
export interface CouponRecord {
  readonly id: number;
  readonly code: string;
  readonly description: string | null;
  readonly discountType: CouponDiscountType;
  readonly discountValue: number;
  readonly currency: string | null;
  readonly maxRedemptions: number | null;
  readonly redemptionCount: number;
  readonly perUserLimit: number;
  readonly minAmountCents: number;
  readonly appliesToPlanId: number | null;
  readonly startsAt: string | null;
  readonly expiresAt: string | null;
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Invoice shape returned by this service (subset used by coupon checkout). */
export interface CouponInvoice {
  readonly id: number;
  readonly userId: number;
  readonly subscriptionId: number | null;
  readonly couponId: number | null;
  readonly number: string;
  /** Final amount charged, in minor units (subtotal - discount). */
  readonly amountCents: number;
  readonly discountCents: number;
  /** Pre-discount amount (`amountCents + discountCents`). */
  readonly subtotalCents: number;
  readonly currency: string;
  readonly status: string;
  readonly provider: string;
  readonly issuedAt: string;
  readonly createdAt: string;
}

/**
 * Distinct rejection reasons. Each failure mode has its own code so callers
 * and tests can distinguish an expired promotion from an exhausted one, a
 * not-yet-started one from a plan-scoped mismatch, and so on.
 */
export type CouponRejectionReason =
  | 'invalid_input'
  | 'coupon_not_found'
  | 'coupon_inactive'
  | 'coupon_not_yet_valid'
  | 'coupon_expired'
  | 'coupon_plan_mismatch'
  | 'coupon_currency_mismatch'
  | 'coupon_min_amount_not_met'
  | 'coupon_exhausted'
  | 'coupon_user_limit_reached'
  | 'coupon_invalid'
  | 'invoice_not_found'
  | 'invoice_already_discounted';

export const COUPON_REJECTION_REASONS: readonly CouponRejectionReason[] = [
  'invalid_input',
  'coupon_not_found',
  'coupon_inactive',
  'coupon_not_yet_valid',
  'coupon_expired',
  'coupon_plan_mismatch',
  'coupon_currency_mismatch',
  'coupon_min_amount_not_met',
  'coupon_exhausted',
  'coupon_user_limit_reached',
  'coupon_invalid',
  'invoice_not_found',
  'invoice_already_discounted',
];

export interface CouponQuoteSuccess {
  readonly ok: true;
  readonly coupon: CouponRecord;
  readonly currency: string;
  readonly planId: number | null;
  readonly subtotalCents: number;
  readonly discountCents: number;
  readonly totalCents: number;
}

export interface CouponRejection {
  readonly ok: false;
  readonly reason: CouponRejectionReason;
  readonly message: string;
}

export type CouponQuoteResult = CouponQuoteSuccess | CouponRejection;

export interface CouponAppliedSuccess extends CouponQuoteSuccess {
  readonly invoice: CouponInvoice;
  readonly usageId: number;
}

export type CouponApplyResult = CouponAppliedSuccess | CouponRejection;

export interface CouponValidationInput {
  readonly code: string;
  readonly amountCents: number;
  readonly currency: string;
  /** Target plan id; when omitted `planCode` is resolved instead. */
  readonly planId?: number | null;
  readonly planCode?: string | null;
  /** Needed for the per-user redemption check. */
  readonly userId?: number | null;
  /** Evaluation time; defaults to the service clock. */
  readonly at?: Date | string | number;
}

export interface ApplyCouponInput {
  readonly code: string;
  /** Existing invoice to discount. When omitted a new open invoice is created. */
  readonly invoiceId?: number;
  readonly userId?: number;
  readonly subscriptionId?: number | null;
  readonly planId?: number | null;
  readonly planCode?: string | null;
  /** Pre-discount amount, required when no `invoiceId` is given. */
  readonly amountCents?: number;
  /** Currency, required when no `invoiceId` is given. */
  readonly currency?: string;
  readonly at?: Date | string | number;
}

export interface CouponServiceOptions {
  readonly now?: () => Date;
  /** Create the billing tables if missing (default true). Idempotent. */
  readonly autoSchema?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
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

function reject(reason: CouponRejectionReason, message: string): CouponRejection {
  return { ok: false, reason, message };
}

function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function normalizeCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.toUpperCase();
}

function normalizeCurrency(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

/** Converts a Date, ISO string or epoch millisecond number to a timestamp. */
function toTimestamp(value: Date | string | number | undefined, fallback: number): number | null {
  if (value === undefined) return fallback;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isNaN(time) ? null : time;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : time;
  }
  return null;
}

function mapCoupon(row: Row): CouponRecord {
  const discountType: CouponDiscountType =
    str(row.discount_type) === 'fixed' ? 'fixed' : 'percent';
  return {
    id: num(row.id),
    code: str(row.code),
    description: nullableStr(row.description),
    discountType,
    discountValue: num(row.discount_value),
    currency: nullableStr(row.currency),
    maxRedemptions: nullableNum(row.max_redemptions),
    redemptionCount: num(row.redemption_count),
    perUserLimit: num(row.per_user_limit),
    minAmountCents: num(row.min_amount_cents),
    appliesToPlanId: nullableNum(row.applies_to_plan_id),
    startsAt: nullableStr(row.starts_at),
    expiresAt: nullableStr(row.expires_at),
    isActive: num(row.is_active) === 1,
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

const INVOICE_COLUMNS = `id, user_id, subscription_id, coupon_id, number, amount_cents,
  discount_cents, currency, status, provider, issued_at, created_at`;

function mapInvoice(row: Row): CouponInvoice {
  const amountCents = num(row.amount_cents);
  const discountCents = num(row.discount_cents);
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
    status: str(row.status),
    provider: str(row.provider),
    issuedAt: str(row.issued_at),
    createdAt: str(row.created_at),
  };
}

/**
 * Computes the discount in integer minor units, with no floating point math.
 *
 * - `percent`: half-up rounding of `amount * value / 100` computed with
 *   `BigInt`, so the result is exact for every safe integer amount.
 * - `fixed`: the coupon's fixed minor-unit value, capped at the amount so the
 *   total can never go negative.
 *
 * Throws for structurally invalid arguments; coupon validation converts that
 * into the `coupon_invalid` reason before calling this.
 */
export function computeDiscount(
  discountType: CouponDiscountType,
  discountValue: number,
  amountCents: number,
): number {
  if (!isSafeNonNegativeInt(amountCents)) {
    throw new RangeError('amountCents must be a non-negative safe integer.');
  }
  if (!Number.isSafeInteger(discountValue) || discountValue <= 0) {
    throw new RangeError('discountValue must be a positive safe integer.');
  }
  if (discountType === 'percent') {
    if (discountValue > 100) {
      throw new RangeError('A percentage discount cannot exceed 100.');
    }
    const numerator = BigInt(amountCents) * BigInt(discountValue);
    const rounded = (numerator + 50n) / 100n;
    return Math.min(amountCents, Number(rounded));
  }
  if (discountType === 'fixed') {
    return Math.min(amountCents, discountValue);
  }
  throw new RangeError(`Unknown discount type: ${String(discountType)}`);
}

/* -------------------------------------------------------------------------- */
/* Service                                                                    */
/* -------------------------------------------------------------------------- */

const COUPONS_TABLE = 'coupons';
const COUPON_USAGE_TABLE = 'coupon_usage';
const INVOICES_TABLE = 'invoices';
const SUBSCRIPTIONS_TABLE = 'subscriptions';
const PLANS_TABLE = 'plans';

export class CouponService {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;

  constructor(db: DatabaseSync, options: CouponServiceOptions = {}) {
    this.db = db;
    this.clock = options.now ?? (() => new Date());
    if (options.autoSchema !== false) {
      this.db.exec(BILLING_DDL);
    }
  }

  /* ------------------------------ Lookups ------------------------------- */

  /** Finds a coupon by case-insensitive code, or null when absent. */
  getCoupon(code: string): CouponRecord | null {
    const normalized = normalizeCode(code);
    if (normalized === null) return null;
    const row = this.db
      .prepare(`SELECT * FROM ${COUPONS_TABLE} WHERE upper(code) = ?`)
      .get(normalized) as Row | undefined;
    return row === undefined ? null : mapCoupon(row);
  }

  /** Reads an invoice by id, or null when absent. */
  getInvoice(invoiceId: number): CouponInvoice | null {
    if (!Number.isInteger(invoiceId) || invoiceId <= 0) return null;
    const row = this.db
      .prepare(`SELECT ${INVOICE_COLUMNS} FROM ${INVOICES_TABLE} WHERE id = ?`)
      .get(invoiceId) as Row | undefined;
    return row === undefined ? null : mapInvoice(row);
  }

  /* ----------------------------- Validation ----------------------------- */

  /**
   * Validates a coupon against an order and returns the deterministic quote.
   * Performs no writes. Every failure carries a specific reason code.
   */
  validate(input: CouponValidationInput): CouponQuoteResult {
    if (input === null || typeof input !== 'object') {
      return reject('invalid_input', 'Coupon validation input is required.');
    }
    const code = normalizeCode(input.code);
    if (code === null) {
      return reject('invalid_input', 'A coupon code is required.');
    }
    if (!isSafeNonNegativeInt(input.amountCents)) {
      return reject('invalid_input', 'Order amount must be a non-negative integer.');
    }
    const currency = normalizeCurrency(input.currency);
    if (currency === null) {
      return reject('invalid_input', 'A three-letter currency code is required.');
    }
    const nowMs = toTimestamp(input.at, this.clock().getTime());
    if (nowMs === null) {
      return reject('invalid_input', 'Evaluation time is not a valid date.');
    }

    let planId: number | null = null;
    if (input.planId !== undefined && input.planId !== null) {
      if (!Number.isInteger(input.planId) || input.planId <= 0) {
        return reject('invalid_input', 'Plan id must be a positive integer.');
      }
      planId = input.planId;
    } else if (typeof input.planCode === 'string' && input.planCode.trim() !== '') {
      planId = this.resolvePlanId(input.planCode.trim());
    }

    let userId: number | null = null;
    if (input.userId !== undefined && input.userId !== null) {
      if (!Number.isInteger(input.userId) || input.userId <= 0) {
        return reject('invalid_input', 'User id must be a positive integer.');
      }
      userId = input.userId;
    }

    return this.evaluate({
      code,
      amountCents: input.amountCents,
      currency,
      planId,
      userId,
      atMs: nowMs,
    });
  }

  /** Alias for {@link validate} for callers that prefer an explicit name. */
  validateCoupon(input: CouponValidationInput): CouponQuoteResult {
    return this.validate(input);
  }

  private resolvePlanId(planCode: string): number | null {
    const row = this.db
      .prepare(`SELECT id FROM ${PLANS_TABLE} WHERE code = ?`)
      .get(planCode) as Row | undefined;
    return row === undefined ? null : num(row.id);
  }

  private evaluate(params: {
    code: string;
    amountCents: number;
    currency: string;
    planId: number | null;
    userId: number | null;
    atMs: number;
  }): CouponQuoteResult {
    const { code, amountCents, currency, planId, userId, atMs } = params;

    const couponRow = this.db
      .prepare(`SELECT * FROM ${COUPONS_TABLE} WHERE upper(code) = upper(?)`)
      .get(code) as Row | undefined;
    if (!couponRow) {
      return reject('coupon_not_found', `Coupon ${code} does not exist.`);
    }
    const coupon = mapCoupon(couponRow);

    if (!coupon.isActive) {
      return reject('coupon_inactive', `Coupon ${coupon.code} is not active.`);
    }

    if (coupon.startsAt !== null) {
      const startsMs = Date.parse(coupon.startsAt);
      if (Number.isNaN(startsMs)) {
        return reject('coupon_invalid', `Coupon ${coupon.code} has an invalid start date.`);
      }
      if (atMs < startsMs) {
        return reject('coupon_not_yet_valid', `Coupon ${coupon.code} is not valid yet.`);
      }
    }
    if (coupon.expiresAt !== null) {
      const expiresMs = Date.parse(coupon.expiresAt);
      if (Number.isNaN(expiresMs)) {
        return reject('coupon_invalid', `Coupon ${coupon.code} has an invalid expiry date.`);
      }
      if (atMs > expiresMs) {
        return reject('coupon_expired', `Coupon ${coupon.code} has expired.`);
      }
    }

    // A null applies_to_plan_id means "all plans"; otherwise the order must
    // belong to exactly that plan.
    if (coupon.appliesToPlanId !== null && coupon.appliesToPlanId !== planId) {
      return reject(
        'coupon_plan_mismatch',
        `Coupon ${coupon.code} does not apply to this plan.`,
      );
    }

    if (coupon.currency !== null && coupon.currency.toUpperCase() !== currency) {
      return reject(
        'coupon_currency_mismatch',
        `Coupon ${coupon.code} is only valid in ${coupon.currency.toUpperCase()}.`,
      );
    }

    if (amountCents < coupon.minAmountCents) {
      return reject(
        'coupon_min_amount_not_met',
        `Coupon ${coupon.code} requires a minimum order of ${coupon.minAmountCents} minor units.`,
      );
    }

    if (coupon.maxRedemptions !== null && coupon.redemptionCount >= coupon.maxRedemptions) {
      return reject('coupon_exhausted', `Coupon ${coupon.code} has reached its redemption limit.`);
    }

    if (userId !== null) {
      const usage = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM ${COUPON_USAGE_TABLE}
            WHERE coupon_id = ? AND user_id = ?`,
        )
        .get(coupon.id, userId) as Row;
      if (num(usage.n) >= coupon.perUserLimit) {
        return reject(
          'coupon_user_limit_reached',
          `Coupon ${coupon.code} has already been used by this account.`,
        );
      }
    }

    let discountCents: number;
    try {
      discountCents = computeDiscount(coupon.discountType, coupon.discountValue, amountCents);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reject('coupon_invalid', `Coupon ${coupon.code} is misconfigured: ${message}`);
    }

    return {
      ok: true,
      coupon,
      currency,
      planId,
      subtotalCents: amountCents,
      discountCents,
      totalCents: amountCents - discountCents,
    };
  }

  /* -------------------------------- Apply ------------------------------- */

  /**
   * Applies a coupon to an invoice (or creates an open invoice for it) and
   * atomically records the redemption:
   *  - updates/creates the invoice with `amount_cents = total`,
   *    `discount_cents = discount`, `coupon_id = coupon.id`,
   *  - inserts a `coupon_usage` row,
   *  - increments `coupons.redemption_count`.
   *
   * Re-validates inside the savepoint so a concurrent redemption cannot push
   * usage past `max_redemptions`. Returns a rejection result without any
   * writes when the coupon cannot be applied.
   */
  apply(input: ApplyCouponInput): CouponApplyResult {
    if (input === null || typeof input !== 'object') {
      return reject('invalid_input', 'Coupon application input is required.');
    }
    const code = normalizeCode(input.code);
    if (code === null) {
      return reject('invalid_input', 'A coupon code is required.');
    }
    const nowMs = toTimestamp(input.at, this.clock().getTime());
    if (nowMs === null) {
      return reject('invalid_input', 'Evaluation time is not a valid date.');
    }
    const atIso = new Date(nowMs).toISOString();

    // Resolve the invoice context either from an existing invoice or from the
    // caller-supplied order details.
    let invoiceId: number | null = null;
    let userId: number | null = null;
    let subscriptionId: number | null = null;
    let planId: number | null = null;
    let amountCents: number;
    let currency: string;

    if (input.invoiceId !== undefined && input.invoiceId !== null) {
      if (!Number.isInteger(input.invoiceId) || input.invoiceId <= 0) {
        return reject('invalid_input', 'Invoice id must be a positive integer.');
      }
      const invoice = this.getInvoice(input.invoiceId);
      if (!invoice) {
        return reject('invoice_not_found', `Invoice ${input.invoiceId} does not exist.`);
      }
      if (invoice.couponId !== null || invoice.discountCents > 0) {
        return reject(
          'invoice_already_discounted',
          `Invoice ${invoice.id} already has a coupon applied.`,
        );
      }
      invoiceId = invoice.id;
      userId = invoice.userId;
      subscriptionId = invoice.subscriptionId;
      amountCents = invoice.subtotalCents;
      currency = invoice.currency;
      planId = this.planIdForSubscription(invoice.subscriptionId);
      if (input.planId !== undefined && input.planId !== null) planId = input.planId;
      else if (typeof input.planCode === 'string' && input.planCode.trim() !== '') {
        planId = this.resolvePlanId(input.planCode.trim());
      }
    } else {
      if (!Number.isInteger(input.userId) || (input.userId as number) <= 0) {
        return reject('invalid_input', 'A positive user id is required to create an invoice.');
      }
      if (!isSafeNonNegativeInt(input.amountCents)) {
        return reject('invalid_input', 'A non-negative integer order amount is required.');
      }
      const normalizedCurrency = normalizeCurrency(input.currency);
      if (normalizedCurrency === null) {
        return reject('invalid_input', 'A three-letter currency code is required.');
      }
      userId = input.userId as number;
      amountCents = input.amountCents;
      currency = normalizedCurrency;

      if (input.subscriptionId !== undefined && input.subscriptionId !== null) {
        if (!Number.isInteger(input.subscriptionId) || input.subscriptionId <= 0) {
          return reject('invalid_input', 'Subscription id must be a positive integer.');
        }
        subscriptionId = input.subscriptionId;
      }
      if (input.planId !== undefined && input.planId !== null) {
        if (!Number.isInteger(input.planId) || input.planId <= 0) {
          return reject('invalid_input', 'Plan id must be a positive integer.');
        }
        planId = input.planId;
      } else if (typeof input.planCode === 'string' && input.planCode.trim() !== '') {
        planId = this.resolvePlanId(input.planCode.trim());
      } else if (subscriptionId !== null) {
        planId = this.planIdForSubscription(subscriptionId);
      }
    }

    const quote = this.evaluate({
      code,
      amountCents,
      currency,
      planId,
      userId,
      atMs: nowMs,
    });
    if (!quote.ok) return quote;

    const applied = withSavepoint(this.db, () => {
      // Re-check inside the savepoint against the freshly read row/counters.
      const fresh = this.evaluate({
        code,
        amountCents,
        currency,
        planId,
        userId,
        atMs: nowMs,
      });
      if (!fresh.ok) return fresh;

      let targetInvoiceId = invoiceId;
      let invoice: CouponInvoice;

      if (targetInvoiceId === null) {
        const number = this.nextInvoiceNumber(subscriptionId);
        const inserted = this.db
          .prepare(
            `INSERT INTO ${INVOICES_TABLE}
               (user_id, subscription_id, coupon_id, number, amount_cents,
                discount_cents, currency, status, provider, provider_invoice_id,
                issued_at, paid_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 'local', NULL, ?, NULL, ?)`,
          )
          .run(
            userId,
            subscriptionId,
            fresh.coupon.id,
            number,
            fresh.totalCents,
            fresh.discountCents,
            currency,
            atIso,
            atIso,
          );
        targetInvoiceId = Number(inserted.lastInsertRowid);
      } else {
        this.db
          .prepare(
            `UPDATE ${INVOICES_TABLE}
                SET amount_cents = ?, discount_cents = ?, coupon_id = ?
              WHERE id = ?`,
          )
          .run(fresh.totalCents, fresh.discountCents, fresh.coupon.id, targetInvoiceId);
      }

      const usageInsert = this.db
        .prepare(
          `INSERT INTO ${COUPON_USAGE_TABLE}
             (coupon_id, user_id, invoice_id, subscription_id, discount_cents, used_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          fresh.coupon.id,
          userId,
          targetInvoiceId,
          subscriptionId,
          fresh.discountCents,
          atIso,
        );

      this.db
        .prepare(
          `UPDATE ${COUPONS_TABLE}
              SET redemption_count = redemption_count + 1, updated_at = ?
            WHERE id = ?`,
        )
        .run(atIso, fresh.coupon.id);

      const stored = this.getInvoice(targetInvoiceId as number);
      if (!stored) {
        throw new Error('Coupon application did not persist the invoice.');
      }
      invoice = stored;
      return {
        ok: true as const,
        coupon: fresh.coupon,
        currency: fresh.currency,
        planId: fresh.planId,
        subtotalCents: fresh.subtotalCents,
        discountCents: fresh.discountCents,
        totalCents: fresh.totalCents,
        invoice,
        usageId: Number(usageInsert.lastInsertRowid),
      };
    });

    if (!applied.ok) return applied;

    // Return the coupon with its incremented counter so callers can display
    // remaining redemptions without another read.
    const updatedCoupon = this.getCoupon(code);
    return updatedCoupon ? { ...applied, coupon: updatedCoupon } : applied;
  }

  /** Alias for {@link apply}. */
  applyCoupon(input: ApplyCouponInput): CouponApplyResult {
    return this.apply(input);
  }

  private planIdForSubscription(subscriptionId: number | null): number | null {
    if (subscriptionId === null) return null;
    const row = this.db
      .prepare(`SELECT plan_id FROM ${SUBSCRIPTIONS_TABLE} WHERE id = ?`)
      .get(subscriptionId) as Row | undefined;
    return row === undefined ? null : num(row.plan_id);
  }

  private nextInvoiceNumber(subscriptionId: number | null): string {
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS n FROM ${INVOICES_TABLE} WHERE subscription_id IS ?`)
      .get(subscriptionId) as Row;
    let sequence = num(countRow.n) + 1;
    const prefix = `INV-${String(subscriptionId ?? 0).padStart(6, '0')}-`;
    for (;;) {
      const candidate = `${prefix}${String(sequence).padStart(4, '0')}`;
      const exists = this.db
        .prepare(`SELECT 1 AS present FROM ${INVOICES_TABLE} WHERE number = ?`)
        .get(candidate) as Row | undefined;
      if (!exists) return candidate;
      sequence += 1;
    }
  }
}
