import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  AI_QUOTA_FEATURES,
  BASE_CURRENCY,
  COUPONS,
  PLANS,
  PLAN_ENTITLEMENTS,
  PLAN_PRICES,
  PREMIUM_ENTITLEMENTS,
  STATIC_EXCHANGE_RATES,
  runSeed,
} from '../scripts/seed.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function makeTempDir() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-plans-'));
  return {
    root,
    dbPath: path.join(root, 'nested', 'cookella.db'),
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function configValue(db, key) {
  const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key);
  assert.ok(row, `config key ${key} must be seeded`);
  return String(row.value);
}

function seedFresh(tmp) {
  return runSeed({ dbPath: tmp.dbPath });
}

/* -------------------------------------------------------------------------- */
/* 1. Plans                                                                   */
/* -------------------------------------------------------------------------- */

test('seed creates a free plan plus monthly and annual premium plans with distinct codes', () => {
  const tmp = makeTempDir();
  try {
    seedFresh(tmp);

    withDb(tmp.dbPath, (db) => {
      const plans = db
        .prepare(
          'SELECT id, code, tier, name_en, name_fa, features, trial_days, is_active, sort_order FROM plans ORDER BY sort_order, code',
        )
        .all();

      const codes = plans.map((plan) => String(plan.code));
      assert.deepEqual(codes, ['free', 'premium_monthly', 'premium_annual']);
      assert.equal(new Set(codes).size, codes.length, 'plan codes must be distinct');

      // Every seeded fixture plan is present exactly once.
      assert.equal(plans.length, PLANS.length);
      for (const fixture of PLANS) {
        assert.equal(codes.filter((code) => code === fixture.code).length, 1);
      }

      const byCode = new Map(plans.map((plan) => [String(plan.code), plan]));

      const free = byCode.get('free');
      assert.equal(free.tier, 'free');
      assert.equal(Number(free.trial_days), 0);
      assert.equal(Number(free.is_active), 1);

      for (const code of ['premium_monthly', 'premium_annual']) {
        const plan = byCode.get(code);
        assert.ok(plan, `${code} must exist`);
        assert.equal(plan.tier, 'premium');
        assert.equal(Number(plan.is_active), 1);
        assert.ok(Number(plan.trial_days) > 0, `${code} should offer a trial`);
        assert.ok(String(plan.name_en).length > 0 && String(plan.name_fa).length > 0);
        const features = JSON.parse(String(plan.features));
        assert.ok(features.includes('premium_recipes'), `${code} should list premium recipes`);
        assert.ok(features.includes('ai_tools'), `${code} should list AI tools`);
      }
    });
  } finally {
    tmp.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* 2. Entitlements                                                            */
/* -------------------------------------------------------------------------- */

test('premium plans carry premium recipe access, AI availability and numeric AI quota limits', () => {
  const tmp = makeTempDir();
  try {
    seedFresh(tmp);

    withDb(tmp.dbPath, (db) => {
      const entitlementRows = (planCode) =>
        db
          .prepare(
            `SELECT e.feature, e.is_enabled, e.limit_value
               FROM entitlements e
               JOIN plans p ON p.id = e.plan_id
              WHERE p.code = ?
              ORDER BY e.feature`,
          )
          .all(planCode);

      for (const planCode of ['premium_monthly', 'premium_annual']) {
        const rows = entitlementRows(planCode);
        assert.equal(
          rows.length,
          PREMIUM_ENTITLEMENTS.length,
          `${planCode} should have one row per configured feature`,
        );
        const features = rows.map((row) => String(row.feature));
        assert.equal(new Set(features).size, features.length, 'no duplicate feature rows');

        const byFeature = new Map(rows.map((row) => [String(row.feature), row]));

        // Premium recipe access.
        const premiumRecipes = byFeature.get('premium_recipes');
        assert.ok(premiumRecipes, `${planCode} must declare premium_recipes`);
        assert.equal(Number(premiumRecipes.is_enabled), 1);

        // AI availability plus explicit quota limits on every AI tool.
        for (const feature of AI_QUOTA_FEATURES) {
          const row = byFeature.get(feature);
          assert.ok(row, `${planCode} must declare ${feature}`);
          assert.equal(Number(row.is_enabled), 1, `${planCode}.${feature} must be enabled`);
          assert.equal(
            typeof row.limit_value === 'number' && Number.isInteger(row.limit_value),
            true,
            `${planCode}.${feature} must have an integer quota limit`,
          );
          assert.ok(
            row.limit_value > 0,
            `${planCode}.${feature} quota must be a positive limit`,
          );
        }

        // The assistant and generation quotas are present with distinct limits.
        assert.equal(Number(byFeature.get('ai_assistant').limit_value), 100);
        assert.equal(Number(byFeature.get('recipe_generation').limit_value), 30);

        // Non-AI conveniences remain unlimited.
        assert.equal(byFeature.get('shopping_lists').limit_value, null);
        assert.equal(byFeature.get('offline_cooking').limit_value, null);
      }

      // The free plan is not premium: premium recipes and generation are off,
      // and its AI allowance is strictly smaller than the premium quota.
      const freeRows = entitlementRows('free');
      const freeByFeature = new Map(
        freeRows.map((row) => [String(row.feature), row]),
      );
      assert.equal(Number(freeByFeature.get('premium_recipes').is_enabled), 0);
      assert.equal(Number(freeByFeature.get('recipe_generation').is_enabled), 0);
      assert.equal(Number(freeByFeature.get('ai_assistant').is_enabled), 1);
      assert.ok(
        Number(freeByFeature.get('ai_assistant').limit_value) <
          Number(byFeatureLimit(entitlementRows, 'premium_monthly', 'ai_assistant')),
        'free AI quota must be lower than the premium quota',
      );

      // The seeded rows mirror the fixture definition exactly.
      for (const [planCode, expected] of Object.entries(PLAN_ENTITLEMENTS)) {
        const rows = entitlementRows(planCode);
        const actual = rows.map((row) => ({
          feature: String(row.feature),
          is_enabled: Number(row.is_enabled),
          limit_value: row.limit_value === null ? null : Number(row.limit_value),
        }));
        const wanted = [...expected]
          .map((entry) => ({
            feature: entry.feature,
            is_enabled: entry.is_enabled,
            limit_value: entry.limit_value,
          }))
          .sort((a, b) => a.feature.localeCompare(b.feature));
        assert.deepEqual(actual, wanted, `${planCode} entitlements must match the fixture`);
      }
    });
  } finally {
    tmp.cleanup();
  }
});

function byFeatureLimit(entitlementRows, planCode, feature) {
  const row = entitlementRows(planCode).find((entry) => String(entry.feature) === feature);
  assert.ok(row, `${planCode} must declare ${feature}`);
  return row.limit_value;
}

/* -------------------------------------------------------------------------- */
/* 3. Prices, base currency and static exchange rates                         */
/* -------------------------------------------------------------------------- */

test('prices exist for the base currency and additional currencies backed by static rates', () => {
  const tmp = makeTempDir();
  try {
    seedFresh(tmp);

    withDb(tmp.dbPath, (db) => {
      const baseCurrency = configValue(db, 'base_currency');
      assert.equal(baseCurrency, BASE_CURRENCY);
      assert.equal(baseCurrency, 'USD');
      assert.equal(configValue(db, 'default_currency'), baseCurrency);

      const rates = JSON.parse(configValue(db, 'exchange_rates'));
      assert.equal(typeof rates, 'object');
      assert.equal(rates[baseCurrency], 1, 'base currency rate must be 1');
      assert.deepEqual(rates, STATIC_EXCHANGE_RATES);

      const supported = JSON.parse(configValue(db, 'supported_currencies'));
      assert.ok(Array.isArray(supported));
      assert.ok(supported.includes(baseCurrency));

      const prices = db
        .prepare(
          `SELECT pl.code AS plan_code, pp.currency, pp.interval, pp.amount_cents,
                  pp.country_code, pp.is_active
             FROM plan_prices pp
             JOIN plans pl ON pl.id = pp.plan_id
            ORDER BY pl.code, pp.currency, pp.interval`,
        )
        .all();
      assert.equal(prices.length, PLAN_PRICES.length);

      const currencies = [...new Set(prices.map((row) => String(row.currency)))];
      assert.ok(currencies.includes(baseCurrency), 'base currency must have prices');
      const additional = currencies.filter((currency) => currency !== baseCurrency);
      assert.ok(
        additional.length >= 2,
        `expected at least two additional currencies, found ${additional.join(', ')}`,
      );

      // Every priced currency also has a configured static rate, and every
      // configured rate is a positive finite number.
      for (const currency of currencies) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(rates, currency),
          true,
          `missing static exchange rate for ${currency}`,
        );
        const rate = rates[currency];
        assert.equal(typeof rate, 'number');
        assert.ok(Number.isFinite(rate) && rate > 0, `invalid rate for ${currency}`);
        assert.ok(supported.includes(currency), `${currency} must be listed as supported`);
      }

      // Premium monthly and annual plans are each priced in the base currency
      // and in every additional currency, for the matching billing interval.
      for (const { code, interval } of [
        { code: 'premium_monthly', interval: 'monthly' },
        { code: 'premium_annual', interval: 'annual' },
      ]) {
        const planPrices = prices.filter((row) => String(row.plan_code) === code);
        assert.ok(planPrices.length > 0);
        for (const row of planPrices) {
          assert.equal(
            String(row.interval),
            interval,
            `${code} must only carry ${interval} prices`,
          );
          assert.equal(Number(row.is_active), 1);
          assert.ok(Number(row.amount_cents) > 0, `${code} ${row.currency} must cost > 0`);
        }
        const pricedCurrencies = planPrices.map((row) => String(row.currency));
        for (const currency of currencies) {
          assert.ok(
            pricedCurrencies.includes(currency),
            `${code} should be priced in ${currency}`,
          );
        }

        // Static rates are consistent with the seeded amounts: converting each
        // local price back to the base currency lands within 1% of the base
        // price for the same plan and interval. Prices are stored in the
        // currency's smallest unit; IRR is a zero-decimal currency.
        const minorUnits = (currency) => (currency === 'IRR' ? 1 : 100);
        const baseRow = planPrices.find((row) => String(row.currency) === baseCurrency);
        assert.ok(baseRow);
        const baseAmount = Number(baseRow.amount_cents);
        for (const row of planPrices) {
          const currency = String(row.currency);
          const localMajor = Number(row.amount_cents) / minorUnits(currency);
          const convertedToBase = localMajor / rates[currency];
          const baseMajor = baseAmount / minorUnits(baseCurrency);
          const relativeError = Math.abs(convertedToBase - baseMajor) / baseMajor;
          assert.ok(
            relativeError <= 0.01,
            `${code} ${currency} price ${row.amount_cents} implies ${convertedToBase.toFixed(2)} ${baseCurrency} vs ${baseMajor}`,
          );
        }
      }

      // The free plan is free in the base currency for both intervals.
      const freePrices = prices.filter((row) => String(row.plan_code) === 'free');
      assert.ok(freePrices.length >= 2);
      for (const row of freePrices) {
        assert.equal(String(row.currency), baseCurrency);
        assert.equal(Number(row.amount_cents), 0);
      }
    });
  } finally {
    tmp.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* 4. Coupons                                                                 */
/* -------------------------------------------------------------------------- */

test('seed includes coupons that are currently valid and a coupon that is expired', () => {
  const tmp = makeTempDir();
  try {
    seedFresh(tmp);

    withDb(tmp.dbPath, (db) => {
      const nowIso = new Date().toISOString();
      const coupons = db
        .prepare(
          `SELECT id, code, discount_type, discount_value, currency, max_redemptions,
                  redemption_count, per_user_limit, min_amount_cents, applies_to_plan_id,
                  starts_at, expires_at, is_active, created_by
             FROM coupons
            ORDER BY code`,
        )
        .all();
      assert.equal(coupons.length, COUPONS.length);

      const byCode = new Map(coupons.map((row) => [String(row.code), row]));

      // At least one coupon is enabled and inside its validity window by the
      // application clock and by SQLite's own clock.
      const activeInWindow = coupons.filter(
        (row) =>
          Number(row.is_active) === 1 &&
          String(row.starts_at) <= nowIso &&
          String(row.expires_at) >= nowIso,
      );
      assert.ok(activeInWindow.length >= 1, 'expected at least one active coupon');

      const sqliteValid = db
        .prepare(
          `SELECT code FROM coupons
            WHERE is_active = 1
              AND starts_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
              AND expires_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            ORDER BY code`,
        )
        .all()
        .map((row) => String(row.code));
      assert.ok(sqliteValid.length >= 1, 'SQLite must also see a valid coupon');
      assert.deepEqual(
        activeInWindow.map((row) => String(row.code)).sort(),
        sqliteValid,
      );

      // At least one coupon is outside its window because it has expired.
      const expired = coupons.filter((row) => String(row.expires_at) < nowIso);
      assert.ok(expired.length >= 1, 'expected at least one expired coupon');
      assert.ok(
        expired.some((row) => Number(row.is_active) === 1),
        'expired fixture should be flagged active but be outside its dates',
      );

      // The documented fixtures carry the expected shapes.
      const welcome = byCode.get('WELCOME20');
      assert.ok(welcome);
      assert.equal(welcome.discount_type, 'percent');
      assert.equal(Number(welcome.discount_value), 20);
      assert.equal(welcome.applies_to_plan_id, null);
      assert.equal(Number(welcome.is_active), 1);
      assert.ok(String(welcome.starts_at) <= nowIso && String(welcome.expires_at) >= nowIso);
      assert.equal(Number(welcome.redemption_count), 0);
      assert.ok(Number(welcome.created_by) > 0);

      const expiredRow = byCode.get('EXPIRED25');
      assert.ok(expiredRow);
      assert.equal(expiredRow.discount_type, 'percent');
      assert.equal(Number(expiredRow.discount_value), 25);
      assert.ok(String(expiredRow.expires_at) < nowIso, 'EXPIRED25 must be in the past');
      assert.ok(String(expiredRow.starts_at) < String(expiredRow.expires_at));

      // Plan-scoped coupons point at the right premium plan.
      const annualPlan = db
        .prepare("SELECT id FROM plans WHERE code = 'premium_annual'")
        .get();
      const monthlyPlan = db
        .prepare("SELECT id FROM plans WHERE code = 'premium_monthly'")
        .get();
      assert.equal(Number(byCode.get('ANNUAL30').applies_to_plan_id), Number(annualPlan.id));

      const save = byCode.get('SAVE5');
      assert.equal(save.discount_type, 'fixed');
      assert.equal(Number(save.discount_value), 500);
      assert.equal(save.currency, 'USD');
      assert.equal(Number(save.min_amount_cents), 999);
      assert.equal(Number(save.applies_to_plan_id), Number(monthlyPlan.id));

      // Every coupon satisfies the schema's discount invariants.
      for (const row of coupons) {
        const value = Number(row.discount_value);
        assert.ok(value > 0);
        if (row.discount_type === 'percent') {
          assert.ok(value >= 1 && value <= 100);
        }
        assert.ok(Number(row.per_user_limit) > 0);
        assert.ok(String(row.starts_at) <= String(row.expires_at));
      }
    });
  } finally {
    tmp.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* 5. Idempotency of plans, prices and coupons                                */
/* -------------------------------------------------------------------------- */

test('seeding twice produces identical plan, price and coupon row counts and ids', () => {
  const tmp = makeTempDir();
  try {
    const first = seedFresh(tmp);
    assert.equal(first.totals.updated, 0);

    const countedTables = ['plans', 'plan_prices', 'entitlements', 'coupons'];
    const snapshot = () =>
      withDb(tmp.dbPath, (db) => {
        const counts = {};
        for (const table of countedTables) {
          counts[table] = Number(
            db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
          );
        }
        return {
          counts,
          plans: db
            .prepare('SELECT id, code FROM plans ORDER BY id')
            .all()
            .map((row) => ({ id: Number(row.id), code: String(row.code) })),
          prices: db
            .prepare('SELECT id, plan_id, currency, interval, country_code FROM plan_prices ORDER BY id')
            .all()
            .map((row) => ({
              id: Number(row.id),
              plan_id: Number(row.plan_id),
              currency: String(row.currency),
              interval: String(row.interval),
              country_code: String(row.country_code),
            })),
          coupons: db
            .prepare('SELECT id, code, starts_at, expires_at FROM coupons ORDER BY id')
            .all()
            .map((row) => ({
              id: Number(row.id),
              code: String(row.code),
              starts_at: String(row.starts_at),
              expires_at: String(row.expires_at),
            })),
        };
      });

    const before = snapshot();
    assert.ok(before.counts.plans >= 3);
    assert.ok(before.counts.plan_prices > 0);
    assert.ok(before.counts.entitlements > 0);
    assert.equal(before.counts.coupons, COUPONS.length);

    const second = seedFresh(tmp);
    assert.equal(second.totals.inserted, 0);
    assert.equal(second.totals.updated, 0);

    const after = snapshot();
    assert.deepEqual(after.counts, before.counts);
    assert.deepEqual(after.plans, before.plans);
    assert.deepEqual(after.prices, before.prices);
    assert.deepEqual(after.coupons, before.coupons);

    for (const entity of ['plans', 'plan_prices', 'entitlements', 'coupons']) {
      const summary = second.entities.find((entry) => entry.entity === entity);
      assert.ok(summary, `summary must include ${entity}`);
      assert.equal(summary.inserted, 0, `${entity} inserted on reseed`);
      assert.equal(summary.updated, 0, `${entity} updated on reseed`);
      assert.equal(
        summary.unchanged,
        before.counts[entity],
        `${entity} should report every row unchanged`,
      );
    }
  } finally {
    tmp.cleanup();
  }
});
