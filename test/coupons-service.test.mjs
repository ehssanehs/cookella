/**
 * Tests for the coupons domain service
 * (src/server/domain/coupons/service.ts): validation of percentage and fixed
 * discounts, plan scoping, validity windows, usage limits, exact integer
 * discount arithmetic and persistence of discounted invoices/counters.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  COUPON_REJECTION_REASONS,
  CouponService,
  computeDiscount,
} from '../src/server/domain/coupons/service.ts';

/* -------------------------------------------------------------------------- */
/* Fixture                                                                    */
/* -------------------------------------------------------------------------- */

function createFixture() {
  const db = new DatabaseSync(':memory:');
  let current = new Date('2026-12-29T10:00:00.000Z');
  const now = () => new Date(current.getTime());
  const service = new CouponService(db, { now });

  const insertPlan = db.prepare(
    `INSERT INTO plans (code, name_en, name_fa, tier, features, trial_days, is_active, sort_order)
     VALUES (?, ?, ?, ?, '[]', 0, 1, ?)`,
  );
  const planIds = {};
  for (const [code, tier, order] of [
    ['premium_monthly', 'premium', 1],
    ['premium_annual', 'premium', 2],
    ['free', 'free', 0],
  ]) {
    const result = insertPlan.run(code, code, code, tier, order);
    planIds[code] = Number(result.lastInsertRowid);
  }

  const insertCoupon = db.prepare(
    `INSERT INTO coupons (code, description, discount_type, discount_value, currency,
       max_redemptions, redemption_count, per_user_limit, min_amount_cents,
       applies_to_plan_id, starts_at, expires_at, is_active, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, NULL)`,
  );

  function addCoupon(overrides) {
    const coupon = {
      code: 'SAVE20',
      description: null,
      discount_type: 'percent',
      discount_value: 20,
      currency: null,
      max_redemptions: null,
      per_user_limit: 10,
      min_amount_cents: 0,
      applies_to_plan_code: null,
      starts_at: '2026-01-01T00:00:00.000Z',
      expires_at: '2035-12-31T23:59:59.000Z',
      is_active: 1,
      ...overrides,
    };
    const result = insertCoupon.run(
      coupon.code,
      coupon.description,
      coupon.discount_type,
      coupon.discount_value,
      coupon.currency,
      coupon.max_redemptions,
      coupon.per_user_limit,
      coupon.min_amount_cents,
      coupon.applies_to_plan_code ? planIds[coupon.applies_to_plan_code] : null,
      coupon.starts_at,
      coupon.expires_at,
      coupon.is_active,
    );
    return Number(result.lastInsertRowid);
  }

  return {
    db,
    service,
    planIds,
    addCoupon,
    setNow(iso) {
      current = new Date(iso);
    },
    close() {
      db.close();
    },
  };
}

function couponRow(db, code) {
  return db.prepare('SELECT * FROM coupons WHERE code = ?').get(code);
}

function count(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
}

/* -------------------------------------------------------------------------- */
/* Deterministic discounts                                                    */
/* -------------------------------------------------------------------------- */

test('percentage coupon reduces the invoice by the expected deterministic amount and persists it', (t) => {
  const fx = createFixture();
  t.after(() => fx.close());
  fx.addCoupon({
    code: 'WELCOME20',
    discount_type: 'percent',
    discount_value: 20,
    max_redemptions: 100,
  });

  // 20% of 999 = 199.8 -> half-up 200; total 799.
  const result = fx.service.apply({
    code: 'welcome20',
    userId: 7,
    planId: fx.planIds.premium_monthly,
    amountCents: 999,
    currency: 'USD',
  });

  assert.equal(result.ok, true);
  assert.equal(result.coupon.code, 'WELCOME20');
  assert.equal(result.subtotalCents, 999);
  assert.equal(result.discountCents, 200);
  assert.equal(result.totalCents, 799);
  assert.equal(result.invoice.amountCents, 799);
  assert.equal(result.invoice.discountCents, 200);
  assert.equal(result.invoice.subtotalCents, 999);
  assert.equal(result.invoice.couponId, result.coupon.id);
  assert.equal(result.invoice.currency, 'USD');

  // The discounted amount is persisted on the invoice row itself.
  const row = fx.db.prepare('SELECT * FROM invoices WHERE id = ?').get(result.invoice.id);
  assert.equal(Number(row.amount_cents), 799);
  assert.equal(Number(row.discount_cents), 200);
  assert.equal(Number(row.coupon_id), result.coupon.id);
  assert.equal(row.number, result.invoice.number);

  // A usage row records the redemption against the invoice.
  const usage = fx.db.prepare('SELECT * FROM coupon_usage').all();
  assert.equal(usage.length, 1);
  assert.equal(Number(usage[0].coupon_id), result.coupon.id);
  assert.equal(Number(usage[0].user_id), 7);
  assert.equal(Number(usage[0].invoice_id), result.invoice.id);
  assert.equal(Number(usage[0].discount_cents), 200);

  // Reading the invoice back through the service matches.
  const stored = fx.service.getInvoice(result.invoice.id);
  assert.equal(stored.amountCents, 799);
  assert.equal(stored.discountCents, 200);
  assert.equal(stored.couponId, result.coupon.id);
});

test('fixed coupon subtracts its minor-unit value, capped at the order amount', (t) => {
  const fx = createFixture();
  t.after(() => fx.close());
  fx.addCoupon({
    code: 'SAVE5',
    discount_type: 'fixed',
    discount_value: 500,
    currency: 'USD',
    applies_to_plan_code: 'premium_monthly',
  });

  const normal = fx.service.apply({
    code: 'SAVE5',
    userId: 1,
    planId: fx.planIds.premium_monthly,
    amountCents: 999,
    currency: 'USD',
  });
  assert.equal(normal.ok, true);
  assert.equal(normal.discountCents, 500);
  assert.equal(normal.totalCents, 499);
  assert.equal(normal.invoice.amountCents, 499);
  assert.equal(normal.invoice.discountCents, 500);
  const row = fx.db.prepare('SELECT * FROM invoices WHERE id = ?').get(normal.invoice.id);
  assert.equal(Number(row.amount_cents), 499);
  assert.equal(Number(row.discount_cents), 500);

  // A fixed discount larger than the order never pushes the total negative.
  fx.addCoupon({ code: 'BIGFIX', discount_type: 'fixed', discount_value: 5000 });
  const capped = fx.service.apply({
    code: 'BIGFIX',
    userId: 2,
    planId: fx.planIds.premium_monthly,
    amountCents: 300,
    currency: 'USD',
  });
  assert.equal(capped.ok, true);
  assert.equal(capped.discountCents, 300);
  assert.equal(capped.totalCents, 0);
  assert.equal(capped.invoice.amountCents, 0);
});

test('discount arithmetic is exact integer math, free of floating-point drift', () => {
  // [amountCents, percent, expectedDiscountCents]
  const cases = [
    [999, 20, 200], // 199.8 -> 200
    [9990, 30, 2997], // 2997 exact
    [1005, 10, 101], // 100.5 -> 101 (half-up)
    [1999, 15, 300], // 299.85 -> 300
    [2999, 10, 300], // 299.9 -> 300 (naive float gives 299.90000000000003)
    [12345, 7, 864], // 864.15 -> 864
    [150, 1, 2], // 1.5 -> 2
    [50, 1, 1], // 0.5 -> 1 (half-up)
    [1, 1, 0], // 0.01 -> 0
    [100, 15, 15],
    [333, 33, 110], // 109.89 -> 110
    [7777, 25, 1944], // 1944.25 -> 1944
  ];
  for (const [amount, percent, expected] of cases) {
    assert.equal(
      computeDiscount('percent', percent, amount),
      expected,
      `${percent}% of ${amount} should be ${expected}`,
    );
  }

  // Cross-check the BigInt half-up formula over a wide deterministic sweep.
  for (let amount = 0; amount <= 2500; amount += 1) {
    for (let percent = 1; percent <= 100; percent += 1) {
      const expected = Number((BigInt(amount) * BigInt(percent) + 50n) / 100n);
      assert.equal(computeDiscount('percent', percent, amount), expected);
    }
  }

  // Fixed discounts are literal integer subtractions capped at the amount.
  assert.equal(computeDiscount('fixed', 500, 999), 500);
  assert.equal(computeDiscount('fixed', 1999, 1999), 1999);
  assert.equal(computeDiscount('fixed', 9999, 250), 250);

  // And the service's quote matches the pure computation.
  const fx = createFixture();
  try {
    fx.addCoupon({ code: 'P10', discount_type: 'percent', discount_value: 10 });
    for (const [amount, expected] of [
      [1999, 200],
      [1005, 101],
      [2999, 300],
      [333, 33],
    ]) {
      const quote = fx.service.validate({
        code: 'P10',
        amountCents: amount,
        currency: 'USD',
      });
      assert.equal(quote.ok, true);
      assert.equal(quote.discountCents, expected, `10% of ${amount}`);
      assert.equal(quote.totalCents, amount - expected);
    }
  } finally {
    fx.close();
  }
});

/* -------------------------------------------------------------------------- */
/* Rejection reasons                                                          */
/* -------------------------------------------------------------------------- */

test('expired, not-yet-valid, exhausted and plan-mismatched coupons return distinct reason codes', (t) => {
  const fx = createFixture();
  t.after(() => fx.close());

  fx.addCoupon({
    code: 'EXPIRED25',
    discount_type: 'percent',
    discount_value: 25,
    starts_at: '2025-01-01T00:00:00.000Z',
    expires_at: '2025-12-31T23:59:59.000Z',
  });
  fx.addCoupon({
    code: 'FUTURE10',
    discount_type: 'percent',
    discount_value: 10,
    starts_at: '2027-01-01T00:00:00.000Z',
    expires_at: '2027-12-31T23:59:59.000Z',
  });
  fx.addCoupon({
    code: 'EXHAUSTED',
    discount_type: 'percent',
    discount_value: 10,
    max_redemptions: 1,
  });
  fx.addCoupon({
    code: 'ANNUAL30',
    discount_type: 'percent',
    discount_value: 30,
    applies_to_plan_code: 'premium_annual',
  });
  fx.addCoupon({ code: 'OFF', discount_type: 'fixed', discount_value: 100, is_active: 0 });
  fx.addCoupon({
    code: 'USDONLY',
    discount_type: 'fixed',
    discount_value: 100,
    currency: 'USD',
  });
  fx.addCoupon({
    code: 'MINORDER',
    discount_type: 'fixed',
    discount_value: 100,
    min_amount_cents: 1000,
  });
  fx.addCoupon({
    code: 'ONCE',
    discount_type: 'percent',
    discount_value: 10,
    per_user_limit: 1,
  });

  // Exhausted coupon: burn its single redemption first.
  const burn = fx.service.apply({
    code: 'EXHAUSTED',
    userId: 1,
    amountCents: 1000,
    currency: 'USD',
  });
  assert.equal(burn.ok, true);
  assert.equal(Number(couponRow(fx.db, 'EXHAUSTED').redemption_count), 1);

  const cases = [
    ['EXPIRED25', { planCode: 'premium_monthly' }, 'coupon_expired'],
    ['FUTURE10', { planCode: 'premium_monthly' }, 'coupon_not_yet_valid'],
    ['EXHAUSTED', { userId: 2 }, 'coupon_exhausted'],
    ['ANNUAL30', { planCode: 'premium_monthly' }, 'coupon_plan_mismatch'],
    ['MISSING', {}, 'coupon_not_found'],
    ['OFF', {}, 'coupon_inactive'],
    ['USDONLY', { currency: 'EUR' }, 'coupon_currency_mismatch'],
    ['MINORDER', { amountCents: 999 }, 'coupon_min_amount_not_met'],
  ];

  const seen = new Set();
  for (const [code, overrides, expectedReason] of cases) {
    const result = fx.service.validate({
      code,
      amountCents: overrides.amountCents ?? 1000,
      currency: overrides.currency ?? 'USD',
      planCode: overrides.planCode ?? 'premium_monthly',
      userId: overrides.userId ?? 3,
    });
    assert.equal(result.ok, false, `${code} should be rejected`);
    assert.equal(result.reason, expectedReason, `${code} reason`);
    assert.equal(typeof result.message, 'string');
    assert.ok(result.message.length > 0);
    seen.add(result.reason);
  }

  // The four headline reasons required by the spec are all distinct codes.
  const headline = [
    'coupon_expired',
    'coupon_not_yet_valid',
    'coupon_exhausted',
    'coupon_plan_mismatch',
  ];
  assert.equal(new Set(headline).size, 4);
  for (const reason of headline) {
    assert.ok(seen.has(reason), `expected ${reason} to be produced`);
    assert.ok(COUPON_REJECTION_REASONS.includes(reason));
  }

  // Per-user limit gets its own reason too.
  const first = fx.service.apply({
    code: 'ONCE',
    userId: 5,
    amountCents: 1000,
    currency: 'USD',
  });
  assert.equal(first.ok, true);
  const second = fx.service.apply({
    code: 'ONCE',
    userId: 5,
    amountCents: 1000,
    currency: 'USD',
  });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'coupon_user_limit_reached');

  // A plan-scoped coupon is accepted on its own plan.
  const annual = fx.service.validate({
    code: 'ANNUAL30',
    amountCents: 9990,
    currency: 'USD',
    planCode: 'premium_annual',
  });
  assert.equal(annual.ok, true);
  assert.equal(annual.discountCents, 2997);
  assert.equal(annual.totalCents, 6993);

  // An all-plans coupon (applies_to_plan_id NULL) is valid on every plan.
  fx.addCoupon({ code: 'ANYPLAN', discount_type: 'percent', discount_value: 10 });
  for (const planCode of ['premium_monthly', 'premium_annual', 'free']) {
    const quote = fx.service.validate({
      code: 'ANYPLAN',
      amountCents: 1000,
      currency: 'USD',
      planCode,
    });
    assert.equal(quote.ok, true, `ANYPLAN should apply to ${planCode}`);
    assert.equal(quote.discountCents, 100);
  }

  // Validation is read-only: none of the rejections changed counters or invoices.
  assert.equal(count(fx.db, 'coupon_usage'), 2); // EXHAUSTED burn + ONCE first use
  assert.equal(count(fx.db, 'invoices'), 2);
});

test('validity-window boundaries are inclusive at start and end', (t) => {
  const fx = createFixture();
  t.after(() => fx.close());
  fx.addCoupon({
    code: 'WINDOW',
    starts_at: '2026-06-01T00:00:00.000Z',
    expires_at: '2026-06-30T23:59:59.000Z',
  });

  const before = fx.service.validate({
    code: 'WINDOW',
    amountCents: 1000,
    currency: 'USD',
    at: '2026-05-31T23:59:59.999Z',
  });
  assert.equal(before.ok, false);
  assert.equal(before.reason, 'coupon_not_yet_valid');

  const atStart = fx.service.validate({
    code: 'WINDOW',
    amountCents: 1000,
    currency: 'USD',
    at: '2026-06-01T00:00:00.000Z',
  });
  assert.equal(atStart.ok, true);

  const atEnd = fx.service.validate({
    code: 'WINDOW',
    amountCents: 1000,
    currency: 'USD',
    at: '2026-06-30T23:59:59.000Z',
  });
  assert.equal(atEnd.ok, true);

  const after = fx.service.validate({
    code: 'WINDOW',
    amountCents: 1000,
    currency: 'USD',
    at: '2026-07-01T00:00:00.000Z',
  });
  assert.equal(after.ok, false);
  assert.equal(after.reason, 'coupon_expired');
});

/* -------------------------------------------------------------------------- */
/* Usage counters                                                             */
/* -------------------------------------------------------------------------- */

test('applying a coupon increments its usage counter and the counter blocks use once the limit is reached', (t) => {
  const fx = createFixture();
  t.after(() => fx.close());
  fx.addCoupon({
    code: 'LIMITED',
    discount_type: 'percent',
    discount_value: 50,
    max_redemptions: 2,
    per_user_limit: 5,
  });

  assert.equal(Number(couponRow(fx.db, 'LIMITED').redemption_count), 0);

  const first = fx.service.apply({
    code: 'LIMITED',
    userId: 1,
    amountCents: 1000,
    currency: 'USD',
  });
  assert.equal(first.ok, true);
  assert.equal(first.coupon.redemptionCount, 1);
  assert.equal(Number(couponRow(fx.db, 'LIMITED').redemption_count), 1);

  const second = fx.service.apply({
    code: 'LIMITED',
    userId: 2,
    amountCents: 2000,
    currency: 'USD',
  });
  assert.equal(second.ok, true);
  assert.equal(second.coupon.redemptionCount, 2);
  assert.equal(Number(couponRow(fx.db, 'LIMITED').redemption_count), 2);
  assert.equal(second.discountCents, 1000);
  assert.equal(second.invoice.amountCents, 1000);

  // Third use is blocked by the exhausted counter and leaves no new rows.
  const invoicesBefore = count(fx.db, 'invoices');
  const usageBefore = count(fx.db, 'coupon_usage');
  const third = fx.service.apply({
    code: 'LIMITED',
    userId: 3,
    amountCents: 5000,
    currency: 'USD',
  });
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'coupon_exhausted');
  assert.equal(Number(couponRow(fx.db, 'LIMITED').redemption_count), 2);
  assert.equal(count(fx.db, 'invoices'), invoicesBefore);
  assert.equal(count(fx.db, 'coupon_usage'), usageBefore);

  // A user with remaining per-user allowance is still blocked globally.
  const quote = fx.service.validate({
    code: 'LIMITED',
    userId: 1,
    amountCents: 1000,
    currency: 'USD',
  });
  assert.equal(quote.ok, false);
  assert.equal(quote.reason, 'coupon_exhausted');
});

test('applying to an existing invoice updates that invoice and rejects a second coupon on it', (t) => {
  const fx = createFixture();
  t.after(() => fx.close());
  fx.addCoupon({ code: 'TEN', discount_type: 'percent', discount_value: 10 });
  fx.addCoupon({ code: 'FIVE', discount_type: 'fixed', discount_value: 500 });

  const inserted = fx.db
    .prepare(
      `INSERT INTO invoices (user_id, subscription_id, coupon_id, number, amount_cents,
         discount_cents, currency, status, provider, issued_at, created_at)
       VALUES (?, NULL, NULL, 'INV-EXISTING-0001', 2000, 0, 'USD', 'open', 'local', ?, ?)`,
    )
    .run(9, '2026-12-29T09:00:00.000Z', '2026-12-29T09:00:00.000Z');
  const invoiceId = Number(inserted.lastInsertRowid);

  const result = fx.service.apply({ code: 'TEN', invoiceId });
  assert.equal(result.ok, true);
  assert.equal(result.invoice.id, invoiceId);
  assert.equal(result.invoice.userId, 9);
  assert.equal(result.subtotalCents, 2000);
  assert.equal(result.discountCents, 200);
  assert.equal(result.totalCents, 1800);
  assert.equal(result.invoice.amountCents, 1800);
  assert.equal(result.invoice.discountCents, 200);

  const row = fx.db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  assert.equal(Number(row.amount_cents), 1800);
  assert.equal(Number(row.discount_cents), 200);
  assert.equal(Number(row.coupon_id), result.coupon.id);
  assert.equal(row.number, 'INV-EXISTING-0001');
  assert.equal(count(fx.db, 'invoices'), 1);

  const usage = fx.db.prepare('SELECT * FROM coupon_usage WHERE invoice_id = ?').all(invoiceId);
  assert.equal(usage.length, 1);
  assert.equal(Number(usage[0].user_id), 9);
  assert.equal(Number(usage[0].discount_cents), 200);

  // Applying a second coupon to the already-discounted invoice is rejected
  // without changing it or incrementing FIVE's counter.
  const again = fx.service.apply({ code: 'FIVE', invoiceId });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'invoice_already_discounted');
  assert.equal(Number(couponRow(fx.db, 'FIVE').redemption_count), 0);
  const after = fx.db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  assert.equal(Number(after.amount_cents), 1800);
  assert.equal(Number(after.discount_cents), 200);

  // Unknown invoice ids are rejected distinctly.
  const missing = fx.service.apply({ code: 'FIVE', invoiceId: 9999 });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'invoice_not_found');
});
