/**
 * Tests for the billing repository
 * (src/server/repositories/billing.repository.ts): plans, per-currency
 * pricing, purchase, renewal, cancellation, expiry, invoices, coupons and
 * lifecycle events.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  COUPONS,
  PLANS,
  PLAN_ENTITLEMENTS,
  PLAN_PRICES,
  STATIC_EXCHANGE_RATES,
  runSeed,
} from '../scripts/seed.ts';
import {
  BillingError,
  BillingRepository,
  addBillingInterval,
  isBillingError,
} from '../src/server/repositories/billing.repository.ts';
import { LocalPaymentProvider } from '../src/server/domain/billing/payment-provider.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function createFixtureRepo(options = {}) {
  const db = new DatabaseSync(':memory:');
  let current = new Date('2026-12-29T10:00:00.000Z');
  const repo = new BillingRepository(db, {
    now: () => new Date(current.getTime()),
    ...options,
  });

  const insertPlan = db.prepare(
    `INSERT INTO plans (code, name_en, name_fa, description_en, description_fa, tier, features, trial_days, is_active, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  );
  const planIds = {};
  for (const plan of PLANS) {
    const result = insertPlan.run(
      plan.code,
      plan.name_en,
      plan.name_fa,
      plan.description_en,
      plan.description_fa,
      plan.tier,
      JSON.stringify(plan.features),
      plan.trial_days,
      plan.sort_order,
    );
    planIds[plan.code] = Number(result.lastInsertRowid);
  }

  const insertPrice = db.prepare(
    `INSERT INTO plan_prices (plan_id, currency, interval, amount_cents, country_code, is_active)
     VALUES (?, ?, ?, ?, ?, 1)`,
  );
  for (const price of PLAN_PRICES) {
    insertPrice.run(
      planIds[price.planCode],
      price.currency,
      price.interval,
      price.amount_cents,
      price.country_code,
    );
  }

  const insertEntitlement = db.prepare(
    `INSERT INTO entitlements (plan_id, user_id, feature, is_enabled, limit_value)
     VALUES (?, NULL, ?, ?, ?)`,
  );
  for (const [code, rows] of Object.entries(PLAN_ENTITLEMENTS)) {
    for (const rule of rows) {
      insertEntitlement.run(planIds[code], rule.feature, rule.is_enabled, rule.limit_value);
    }
  }

  const insertCoupon = db.prepare(
    `INSERT INTO coupons (code, description, discount_type, discount_value, currency,
       max_redemptions, redemption_count, per_user_limit, min_amount_cents,
       applies_to_plan_id, starts_at, expires_at, is_active, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, NULL)`,
  );
  for (const coupon of COUPONS) {
    insertCoupon.run(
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
  }

  repo.setConfigValue('base_currency', 'USD');
  repo.setConfigValue('default_currency', 'USD');
  repo.setConfigValue('supported_currencies', JSON.stringify(Object.keys(STATIC_EXCHANGE_RATES)), 'json');
  repo.setConfigValue('exchange_rates', JSON.stringify(STATIC_EXCHANGE_RATES), 'json');

  return {
    db,
    repo,
    planIds,
    now: () => new Date(current.getTime()),
    setNow(iso) {
      current = new Date(iso);
    },
    advance(ms) {
      current = new Date(current.getTime() + ms);
    },
  };
}

function expectBillingError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof BillingError, `expected BillingError, got ${error}`);
    assert.equal(isBillingError(error), true);
    assert.equal(error.code, code);
    return true;
  });
}

function count(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
}

/* -------------------------------------------------------------------------- */
/* 1. Purchase                                                                */
/* -------------------------------------------------------------------------- */

test('purchasing a plan creates an active subscription and a paid invoice with full details', (t) => {
  const { db, repo, planIds } = createFixtureRepo();
  t.after(() => db.close());

  const result = repo.purchasePlan(1, { planCode: 'premium_monthly' });

  // Subscription carries plan, interval, currency, amount and period.
  assert.equal(result.subscription.userId, 1);
  assert.equal(result.subscription.planId, planIds.premium_monthly);
  assert.equal(result.subscription.planCode, 'premium_monthly');
  assert.equal(result.subscription.status, 'active');
  assert.equal(result.subscription.interval, 'monthly');
  assert.equal(result.subscription.currency, 'USD');
  assert.equal(result.subscription.amountCents, 999);
  assert.equal(result.subscription.provider, 'local');
  assert.equal(result.subscription.startedAt, '2026-12-29T10:00:00.000Z');
  assert.equal(result.subscription.currentPeriodStart, '2026-12-29T10:00:00.000Z');
  assert.equal(result.subscription.currentPeriodEnd, '2027-01-29T10:00:00.000Z');
  assert.equal(result.subscription.cancelAtPeriodEnd, false);
  assert.ok(result.subscription.providerSubscriptionId);
  assert.ok(result.subscription.providerCustomerId);

  // Invoice records amount, currency, plan, interval, status and date.
  const invoice = result.invoice;
  assert.equal(invoice.userId, 1);
  assert.equal(invoice.subscriptionId, result.subscription.id);
  assert.equal(invoice.amountCents, 999);
  assert.equal(invoice.discountCents, 0);
  assert.equal(invoice.subtotalCents, 999);
  assert.equal(invoice.currency, 'USD');
  assert.equal(invoice.planCode, 'premium_monthly');
  assert.equal(invoice.planId, planIds.premium_monthly);
  assert.equal(invoice.interval, 'monthly');
  assert.equal(invoice.status, 'paid');
  assert.equal(invoice.issuedAt, '2026-12-29T10:00:00.000Z');
  assert.equal(invoice.paidAt, '2026-12-29T10:00:00.000Z');
  assert.match(invoice.number, /^INV-000001-0001$/);
  assert.ok(invoice.providerInvoiceId);

  // Both rows are really persisted and visible in billing history.
  assert.equal(count(db, 'subscriptions'), 1);
  assert.equal(count(db, 'invoices'), 1);
  const history = repo.billingHistory(1);
  assert.equal(history.length, 1);
  assert.deepEqual(history[0], invoice);
  assert.deepEqual(repo.getSubscription(result.subscription.id), result.subscription);
  assert.deepEqual(repo.getInvoice(invoice.id), invoice);

  // The status transition is recorded.
  const events = repo.listSubscriptionEvents(result.subscription.id);
  assert.equal(events.length, 1);
  assert.equal(events[0].fromStatus, null);
  assert.equal(events[0].toStatus, 'active');
  assert.equal(events[0].reason, 'purchase');
  assert.equal(events[0].createdAt, '2026-12-29T10:00:00.000Z');

  // Prices follow the plan's billing interval and currency.
  const annual = repo.purchasePlan(2, { planCode: 'premium_annual', currency: 'EUR' });
  assert.equal(annual.subscription.interval, 'annual');
  assert.equal(annual.subscription.currency, 'EUR');
  assert.equal(annual.subscription.amountCents, 8990);
  assert.equal(annual.subscription.currentPeriodEnd, '2027-12-29T10:00:00.000Z');
  assert.equal(annual.invoice.amountCents, 8990);
  assert.equal(annual.invoice.currency, 'EUR');
  assert.equal(annual.invoice.planCode, 'premium_annual');
  assert.equal(annual.invoice.interval, 'annual');
  assert.equal(annual.invoice.status, 'paid');

  // Purchasing the same active plan twice is rejected without extra rows.
  expectBillingError(() => repo.purchasePlan(1, { planCode: 'premium_monthly' }), 'ALREADY_SUBSCRIBED');
  assert.equal(count(db, 'subscriptions'), 2);
  assert.equal(count(db, 'invoices'), 2);

  // Unknown plans and currency/interval combinations are rejected.
  expectBillingError(() => repo.purchasePlan(3, { planCode: 'nope' }), 'PLAN_NOT_FOUND');
  expectBillingError(
    () => repo.purchasePlan(3, { planCode: 'premium_monthly', interval: 'annual' }),
    'INTERVAL_NOT_AVAILABLE',
  );
  expectBillingError(
    () => repo.purchasePlan(3, { planCode: 'premium_monthly', currency: 'CHF' }),
    'CURRENCY_NOT_SUPPORTED',
  );
  expectBillingError(() => repo.purchasePlan(0, { planCode: 'premium_monthly' }), 'INVALID_INPUT');
});

test('purchase strips discounts from the coupon and records its redemption', (t) => {
  const { db, repo } = createFixtureRepo();
  t.after(() => db.close());

  // WELCOME20: 20% off 999 = 199.8 -> 200 cents discount, 799 charged.
  const result = repo.purchasePlan(1, { planCode: 'premium_monthly', couponCode: 'WELCOME20' });
  assert.equal(result.coupon.code, 'WELCOME20');
  assert.equal(result.coupon.discountCents, 200);
  assert.equal(result.coupon.subtotalCents, 999);
  assert.equal(result.coupon.totalCents, 799);
  assert.equal(result.invoice.amountCents, 799);
  assert.equal(result.invoice.discountCents, 200);
  assert.equal(result.invoice.subtotalCents, 999);
  assert.equal(result.invoice.couponId, result.coupon.couponId);
  assert.equal(result.subscription.amountCents, 799);

  const usage = db.prepare('SELECT * FROM coupon_usage').all();
  assert.equal(usage.length, 1);
  assert.equal(Number(usage[0].user_id), 1);
  assert.equal(Number(usage[0].discount_cents), 200);
  assert.equal(Number(usage[0].invoice_id), result.invoice.id);
  const couponRow = db.prepare("SELECT redemption_count FROM coupons WHERE code = 'WELCOME20'").get();
  assert.equal(Number(couponRow.redemption_count), 1);

  // Per-user limit of 1 blocks reuse.
  repo.cancelSubscription(result.subscription.id, { immediate: true });
  expectBillingError(
    () => repo.purchasePlan(1, { planCode: 'premium_annual', couponCode: 'WELCOME20' }),
    'COUPON_LIMIT_REACHED',
  );

  // Another user can still use it; ANNUAL30 only applies to the annual plan.
  expectBillingError(
    () => repo.purchasePlan(2, { planCode: 'premium_monthly', couponCode: 'ANNUAL30' }),
    'COUPON_NOT_APPLICABLE',
  );
  const annual = repo.purchasePlan(2, { planCode: 'premium_annual', couponCode: 'ANNUAL30' });
  assert.equal(annual.coupon.discountCents, Math.round(9990 * 0.3));
  assert.equal(annual.invoice.amountCents, 9990 - Math.round(9990 * 0.3));

  // Fixed coupon: SAVE5 is 500 USD cents off the monthly plan.
  const fixed = repo.purchasePlan(3, { planCode: 'premium_monthly', couponCode: 'SAVE5' });
  assert.equal(fixed.invoice.discountCents, 500);
  assert.equal(fixed.invoice.amountCents, 499);

  // Expired and unknown coupons are rejected.
  expectBillingError(
    () => repo.purchasePlan(4, { planCode: 'premium_monthly', couponCode: 'EXPIRED25' }),
    'COUPON_EXPIRED',
  );
  expectBillingError(
    () => repo.purchasePlan(4, { planCode: 'premium_monthly', couponCode: 'MISSING' }),
    'COUPON_NOT_FOUND',
  );
});

test('a declined payment rolls back the purchase and leaves no subscription or invoice', (t) => {
  const declining = new LocalPaymentProvider({ decline: () => true });
  const { db, repo } = createFixtureRepo({
    providers: { local: declining },
  });
  t.after(() => db.close());

  expectBillingError(() => repo.purchasePlan(1, { planCode: 'premium_monthly' }), 'PAYMENT_FAILED');
  assert.equal(count(db, 'subscriptions'), 0);
  assert.equal(count(db, 'invoices'), 0);
  assert.equal(count(db, 'subscription_events'), 0);
  assert.equal(repo.getCurrentSubscription(1), null);
  assert.equal(repo.listInvoices(1).length, 0);

  // Unknown providers are rejected before charging.
  expectBillingError(
    () => repo.purchasePlan(1, { planCode: 'premium_monthly', provider: 'stripe' }),
    'UNKNOWN_PROVIDER',
  );
});

test('a trial purchase starts trialing with the plan trial length and enables premium access', (t) => {
  const { db, repo } = createFixtureRepo();
  t.after(() => db.close());

  const trial = repo.purchasePlan(1, { planCode: 'premium_monthly', startTrial: true });
  assert.equal(trial.subscription.status, 'trialing');
  assert.equal(trial.subscription.amountCents, 0);
  assert.equal(trial.subscription.currentPeriodStart, '2026-12-29T10:00:00.000Z');
  assert.equal(trial.subscription.currentPeriodEnd, '2027-01-12T10:00:00.000Z');
  assert.equal(trial.invoice.amountCents, 0);
  assert.equal(trial.invoice.status, 'paid');
  assert.equal(trial.invoice.interval, 'monthly');
  assert.equal(trial.invoice.planCode, 'premium_monthly');

  const events = repo.listSubscriptionEvents(trial.subscription.id);
  assert.equal(events[0].toStatus, 'trialing');
  assert.equal(events[0].reason, 'trial_started');
});

/* -------------------------------------------------------------------------- */
/* 2. Renewal and cancellation                                                */
/* -------------------------------------------------------------------------- */

test('renewal extends the current period and issues a new invoice', (t) => {
  const { db, repo, setNow } = createFixtureRepo();
  t.after(() => db.close());

  const first = repo.purchasePlan(1, { planCode: 'premium_monthly' });
  const initialInvoice = first.invoice;

  // Renew while the first period is still running: extension starts at the
  // existing period end, not at "now".
  setNow('2027-01-10T08:00:00.000Z');
  const renewed = repo.renewSubscription(first.subscription.id);
  assert.equal(renewed.subscription.status, 'active');
  assert.equal(renewed.subscription.currentPeriodStart, '2027-01-29T10:00:00.000Z');
  assert.equal(renewed.subscription.currentPeriodEnd, '2027-02-28T10:00:00.000Z');
  assert.equal(renewed.subscription.interval, 'monthly');

  // A fresh paid invoice is added; the original is untouched.
  assert.notEqual(renewed.invoice.id, initialInvoice.id);
  assert.equal(renewed.invoice.number, 'INV-000001-0002');
  assert.equal(renewed.invoice.amountCents, 999);
  assert.equal(renewed.invoice.currency, 'USD');
  assert.equal(renewed.invoice.planCode, 'premium_monthly');
  assert.equal(renewed.invoice.interval, 'monthly');
  assert.equal(renewed.invoice.status, 'paid');
  assert.equal(renewed.invoice.issuedAt, '2027-01-10T08:00:00.000Z');
  assert.equal(renewed.invoice.paidAt, '2027-01-10T08:00:00.000Z');

  const history = repo.billingHistory(1);
  assert.equal(history.length, 2);
  assert.equal(history[0].id, renewed.invoice.id);
  assert.equal(history[1].id, initialInvoice.id);

  const events = repo.listSubscriptionEvents(first.subscription.id);
  assert.deepEqual(
    events.map((event) => [event.fromStatus, event.toStatus, event.reason]),
    [
      [null, 'active', 'purchase'],
      ['active', 'active', 'renewal'],
    ],
  );

  // Monthly periods clamp to the last day of shorter months, and annual
  // renewal extends by a full year.
  assert.equal(addBillingInterval('2027-01-31T00:00:00.000Z', 'monthly'), '2027-02-28T00:00:00.000Z');
  assert.equal(addBillingInterval('2028-02-29T00:00:00.000Z', 'annual'), '2029-02-28T00:00:00.000Z');

  setNow('2026-12-29T10:00:00.000Z');
  const annual = repo.purchasePlan(2, { planCode: 'premium_annual' });
  const annualRenewed = repo.renewSubscription(annual.subscription.id, {
    at: new Date('2027-12-29T10:00:00.000Z'),
  });
  assert.equal(annualRenewed.subscription.currentPeriodStart, '2027-12-29T10:00:00.000Z');
  assert.equal(annualRenewed.subscription.currentPeriodEnd, '2028-12-29T10:00:00.000Z');
  assert.equal(annualRenewed.invoice.interval, 'annual');
  assert.equal(annualRenewed.invoice.amountCents, 9990);
});

test('cancellation stops future renewals: scheduled at period end, or immediately', (t) => {
  const { db, repo, setNow } = createFixtureRepo();
  t.after(() => db.close());

  const purchase = repo.purchasePlan(1, { planCode: 'premium_monthly' });
  const subId = purchase.subscription.id;

  // Scheduled cancellation: access continues, cancel_at_period_end is set.
  setNow('2027-01-05T09:00:00.000Z');
  const scheduled = repo.cancelSubscription(subId);
  assert.equal(scheduled.status, 'active');
  assert.equal(scheduled.cancelAtPeriodEnd, true);
  assert.equal(scheduled.canceledAt, null);
  assert.equal(scheduled.currentPeriodEnd, '2027-01-29T10:00:00.000Z');

  // Renewal is now refused and adds no invoice.
  expectBillingError(() => repo.renewSubscription(subId), 'RENEWAL_BLOCKED');
  assert.equal(repo.listInvoices(1).length, 1);

  const afterCancelEvents = repo.listSubscriptionEvents(subId);
  assert.deepEqual(
    afterCancelEvents.map((event) => [event.fromStatus, event.toStatus, event.reason]),
    [
      [null, 'active', 'purchase'],
      ['active', 'active', 'cancel_scheduled'],
    ],
  );

  // Once the paid period ends, sync moves it to canceled and logs the change.
  setNow('2027-01-29T10:00:01.000Z');
  const transitions = repo.syncExpirations();
  assert.equal(transitions.length, 1);
  assert.equal(transitions[0].toStatus, 'canceled');
  const expired = repo.getSubscription(subId);
  assert.equal(expired.status, 'canceled');
  assert.equal(expired.canceledAt, '2027-01-29T10:00:01.000Z');
  expectBillingError(() => repo.renewSubscription(subId), 'RENEWAL_BLOCKED');
  // Idempotent: nothing left to transition.
  assert.deepEqual(repo.syncExpirations(), []);
  assert.equal(repo.listInvoices(1).length, 1);

  // Immediate cancellation revokes access at once.
  const second = repo.purchasePlan(2, { planCode: 'premium_annual' });
  setNow('2027-02-01T00:00:00.000Z');
  const canceledNow = repo.cancelSubscription(second.subscription.id, { immediate: true });
  assert.equal(canceledNow.status, 'canceled');
  assert.equal(canceledNow.cancelAtPeriodEnd, true);
  assert.equal(canceledNow.canceledAt, '2027-02-01T00:00:00.000Z');
  assert.equal(canceledNow.currentPeriodEnd, '2027-02-01T00:00:00.000Z');
  expectBillingError(() => repo.renewSubscription(second.subscription.id), 'RENEWAL_BLOCKED');
  assert.equal(repo.getCurrentSubscription(2), null);
  const lastEvent = repo
    .listSubscriptionEvents(second.subscription.id)
    .at(-1);
  assert.equal(lastEvent.fromStatus, 'active');
  assert.equal(lastEvent.toStatus, 'canceled');
  assert.equal(lastEvent.reason, 'canceled_immediately');
});

test('renewing a lapsed subscription restores access from the renewal date', (t) => {
  const { db, repo, setNow } = createFixtureRepo();
  t.after(() => db.close());

  const purchase = repo.purchasePlan(1, { planCode: 'premium_monthly' });
  const subId = purchase.subscription.id;

  setNow('2027-03-01T00:00:00.000Z');
  const transitions = repo.syncExpirations();
  assert.deepEqual(
    transitions.map((entry) => [entry.fromStatus, entry.toStatus]),
    [['active', 'expired']],
  );
  assert.equal(repo.getSubscription(subId).status, 'expired');
  assert.equal(repo.getCurrentSubscription(1), null);

  const renewed = repo.renewSubscription(subId);
  assert.equal(renewed.subscription.status, 'active');
  assert.equal(renewed.subscription.currentPeriodStart, '2027-03-01T00:00:00.000Z');
  assert.equal(renewed.subscription.currentPeriodEnd, '2027-04-01T00:00:00.000Z');
  assert.equal(renewed.invoice.amountCents, 999);
  const events = repo.listSubscriptionEvents(subId);
  assert.deepEqual(
    events.map((event) => [event.fromStatus, event.toStatus, event.reason]),
    [
      [null, 'active', 'purchase'],
      ['active', 'expired', 'period_ended'],
      ['expired', 'active', 'renewal_reactivated'],
    ],
  );
});

test('purchasing a different plan supersedes the current subscription atomically', (t) => {
  const { db, repo } = createFixtureRepo();
  t.after(() => db.close());

  const monthly = repo.purchasePlan(1, { planCode: 'premium_monthly' });
  const annual = repo.purchasePlan(1, { planCode: 'premium_annual' });

  const old = repo.getSubscription(monthly.subscription.id);
  assert.equal(old.status, 'canceled');
  assert.equal(old.cancelAtPeriodEnd, true);
  assert.equal(old.canceledAt, '2026-12-29T10:00:00.000Z');
  const oldEvents = repo.listSubscriptionEvents(old.id);
  assert.equal(oldEvents.at(-1).reason, 'superseded');
  assert.equal(oldEvents.at(-1).toStatus, 'canceled');

  assert.equal(annual.subscription.status, 'active');
  assert.equal(repo.getCurrentSubscription(1).id, annual.subscription.id);
  assert.equal(repo.listInvoices(1).length, 2);
});

/* -------------------------------------------------------------------------- */
/* 3. Plans, prices and seed integration                                      */
/* -------------------------------------------------------------------------- */

test('plans, prices and entitlements are read from stored rows and prices resolve per currency and country', (t) => {
  const { db, repo } = createFixtureRepo();
  t.after(() => db.close());

  const plans = repo.listPlans();
  assert.deepEqual(plans.map((plan) => plan.code), ['free', 'premium_monthly', 'premium_annual']);
  const pricing = repo.getPlanPricing('premium_annual');
  assert.equal(pricing.plan.tier, 'premium');
  assert.equal(pricing.plan.trialDays, 14);
  assert.equal(pricing.prices.length, 4);
  assert.equal(pricing.entitlements.length, PLAN_ENTITLEMENTS.premium_annual.length);
  assert.ok(pricing.plan.features.includes('premium_recipes'));

  // Stored per-currency prices are used directly.
  const usd = repo.resolvePlanPrice('premium_monthly', { currency: 'USD' });
  assert.equal(usd.amountCents, 999);
  assert.equal(usd.source, 'plan_price');
  assert.equal(usd.currency, 'USD');
  assert.equal(usd.interval, 'monthly');

  const eur = repo.resolvePlanPrice('premium_monthly', { interval: 'monthly', currency: 'EUR', countryCode: 'de' });
  assert.equal(eur.amountCents, 899);
  assert.equal(eur.source, 'plan_price');
  assert.equal(eur.countryCode, '*');

  // IRR is a regional price: any country falls back to the only IR row.
  const irr = repo.resolvePlanPrice('premium_monthly', { currency: 'IRR' });
  assert.equal(irr.amountCents, 590000000);
  assert.equal(irr.source, 'plan_price');
  assert.equal(irr.countryCode, 'IR');
  const irrAnnual = repo.resolvePlanPrice('premium_annual', { currency: 'IRR', countryCode: 'IR' });
  assert.equal(irrAnnual.interval, 'annual');
  assert.equal(irrAnnual.amountCents, 5900000000);

  // Entitlement config is editable and read back on the next call.
  const updated = repo.setPlanEntitlement(pricing.plan.id, 'meal_planning', {
    isEnabled: true,
    limitValue: 42,
  });
  assert.deepEqual(updated, { feature: 'meal_planning', isEnabled: true, limitValue: 42 });
  const meal = repo
    .getPlanEntitlements(pricing.plan.id)
    .find((rule) => rule.feature === 'meal_planning');
  assert.equal(meal.limitValue, 42);
  // Updating only the flag keeps the existing limit.
  repo.setPlanEntitlement(pricing.plan.id, 'meal_planning', { isEnabled: false });
  const mealAfter = repo
    .getPlanEntitlements(pricing.plan.id)
    .find((rule) => rule.feature === 'meal_planning');
  assert.equal(mealAfter.isEnabled, false);
  assert.equal(mealAfter.limitValue, 42);
  // No duplicate rows were created.
  const rows = db
    .prepare("SELECT COUNT(*) AS n FROM entitlements WHERE plan_id = ? AND feature = 'meal_planning'")
    .get(pricing.plan.id);
  assert.equal(Number(rows.n), 1);
});

test('seeded plans, prices, coupons and demo users work end to end on a freshly seeded database', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-billing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'cookella.db');
  runSeed({ dbPath });

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());

  const repo = new BillingRepository(db);
  const demo = db.prepare("SELECT id FROM users WHERE email = 'demo@cookella.example'").get();
  const demoId = Number(demo.id);

  // Seed's base currency, prices and entitlements are visible through the repo.
  const config = repo.getBillingConfig();
  assert.equal(config.baseCurrency, 'USD');
  assert.equal(config.defaultCurrency, 'USD');
  assert.deepEqual([...config.supportedCurrencies].sort(), ['EUR', 'GBP', 'IRR', 'USD']);
  assert.equal(config.exchangeRates.IRR, 59000000);

  const plans = repo.listPlans();
  assert.deepEqual(plans.map((plan) => plan.code), ['free', 'premium_monthly', 'premium_annual']);
  const premium = repo.getPlanPricing('premium_monthly');
  assert.equal(premium.entitlements.find((rule) => rule.feature === 'premium_recipes').isEnabled, true);
  assert.equal(premium.entitlements.find((rule) => rule.feature === 'ai_assistant').limitValue, 100);

  // Buying with a seeded coupon writes subscription, invoice and redemption.
  const purchase = repo.purchasePlan(demoId, {
    planCode: 'premium_monthly',
    currency: 'USD',
    couponCode: 'WELCOME20',
  });
  assert.equal(purchase.subscription.userId, demoId);
  assert.equal(purchase.invoice.amountCents, 799);
  assert.equal(purchase.invoice.discountCents, 200);
  assert.equal(purchase.invoice.currency, 'USD');
  assert.equal(purchase.invoice.planCode, 'premium_monthly');
  assert.equal(purchase.invoice.interval, 'monthly');
  assert.equal(purchase.invoice.status, 'paid');
  assert.ok(purchase.invoice.issuedAt.startsWith('20'));

  const stored = db
    .prepare('SELECT amount_cents, discount_cents, currency, status, subscription_id FROM invoices WHERE id = ?')
    .get(purchase.invoice.id);
  assert.equal(Number(stored.amount_cents), 799);
  assert.equal(Number(stored.discount_cents), 200);
  assert.equal(stored.currency, 'USD');
  assert.equal(stored.status, 'paid');
  assert.equal(Number(stored.subscription_id), purchase.subscription.id);

  const history = repo.billingHistory(demoId);
  assert.equal(history.length, 1);
  assert.equal(history[0].planCode, 'premium_monthly');
  assert.equal(history[0].interval, 'monthly');

  // A non-existent user is rejected when the users table is present.
  expectBillingError(() => repo.purchasePlan(999999, { planCode: 'premium_monthly' }), 'USER_NOT_FOUND');
});
