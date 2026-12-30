/**
 * Tests for AI quotas, tier restrictions, availability flags and cost
 * aggregation (src/server/domain/ai/quotas.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { runMigrations } from '../src/lib/db/migrator.ts';
import {
  PLANS,
  PLAN_ENTITLEMENTS,
  PLAN_PRICES,
  STATIC_EXCHANGE_RATES,
} from '../scripts/seed.ts';
import { BillingRepository } from '../src/server/repositories/billing.repository.ts';
import { EntitlementError, isEntitlementError } from '../src/server/domain/billing/errors.ts';
import {
  AI_QUOTA_FEATURES,
  AiQuotaError,
  AiQuotaService,
  buildUpgradePrompt,
  createAiQuotaService,
  isAiQuotaError,
  quotaPeriodKey,
  resolvePeriodWindow,
} from '../src/server/domain/ai/quotas.ts';

/* -------------------------------------------------------------------------- */
/* Fixture                                                                    */
/* -------------------------------------------------------------------------- */

const FREE_USER = 101;
const OTHER_FREE_USER = 103;
const PREMIUM_USER = 102;

function makeHarness() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db);

  let current = new Date('2026-12-30T10:00:00.000Z');
  const now = () => new Date(current.getTime());
  const repo = new BillingRepository(db, { now });

  for (const [id, email] of [
    [FREE_USER, 'free@example.test'],
    [PREMIUM_USER, 'premium@example.test'],
    [OTHER_FREE_USER, 'other@example.test'],
  ]) {
    db.prepare(
      "INSERT INTO users (id, email, password_hash, display_name) VALUES (?, ?, 'x', 'Test User')",
    ).run(id, email);
  }

  const insertPlan = db.prepare(
    `INSERT INTO plans (code, name_en, name_fa, tier, features, trial_days, is_active, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
  );
  const planIds = {};
  for (const plan of PLANS) {
    const result = insertPlan.run(
      plan.code,
      plan.name_en,
      plan.name_fa,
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
  repo.setConfigValue('base_currency', 'USD');
  repo.setConfigValue('default_currency', 'USD');
  repo.setConfigValue('supported_currencies', JSON.stringify(Object.keys(STATIC_EXCHANGE_RATES)), 'json');
  repo.setConfigValue('exchange_rates', JSON.stringify(STATIC_EXCHANGE_RATES), 'json');
  repo.setConfigValue('ai_enabled', 'true', 'boolean');
  repo.setConfigValue('ai_free_daily_limit', 5, 'number');
  repo.setConfigValue('ai_premium_daily_limit', 100, 'number');

  for (const feature of Object.values({
    a: 'ai_assistant_enabled',
    r: 'ai_recipe_generation_enabled',
    s: 'ai_substitution_enabled',
    m: 'ai_mealplanning_enabled',
    i: 'ai_image_recognition_enabled',
  })) {
    repo.setConfigValue(feature, 'true', 'boolean');
  }
  repo.setConfigValue('ai_meal_planning_enabled', 'true', 'boolean');
  repo.setConfigValue('ai_free_daily_limit', 5, 'number');

  const purchase = repo.purchasePlan(PREMIUM_USER, { planCode: 'premium_monthly' });

  const setConfig = (key, value, type = 'string') => repo.setConfigValue(key, value, type);
  const service = new AiQuotaService(db, { now, repository: repo });

  return {
    db,
    repo,
    service,
    planIds,
    purchase,
    setConfig,
    setNow(iso) {
      current = new Date(iso);
    },
    advance(ms) {
      current = new Date(current.getTime() + ms);
    },
  };
}

function expectQuotaError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof AiQuotaError, `expected AiQuotaError, got ${error}`);
    assert.equal(isAiQuotaError(error), true);
    assert.equal(error.code, code);
    return true;
  });
}

/* -------------------------------------------------------------------------- */
/* 1. Quota exhaustion: specific code + upgrade prompt                        */
/* -------------------------------------------------------------------------- */

test('exhausting the free assistant quota throws AI_QUOTA_EXHAUSTED with limit details and an upgrade prompt', (t) => {
  const { db, service } = makeHarness();
  t.after(() => db.close());

  // Free tier: 5 assistant requests per day (seeded entitlement).
  for (let i = 1; i <= 5; i += 1) {
    const receipt = service.consume(FREE_USER, 'assistant');
    assert.equal(receipt.used, i);
    assert.equal(receipt.limit, 5);
    assert.equal(receipt.remaining, 5 - i);
    assert.equal(receipt.tier, 'free');
    assert.equal(receipt.period, 'day');
  }

  const denied = service.check(FREE_USER, 'assistant');
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'quota_exhausted');
  assert.equal(denied.errorCode, 'AI_QUOTA_EXHAUSTED');
  assert.equal(denied.used, 5);
  assert.equal(denied.limit, 5);
  assert.equal(denied.remaining, 0);
  assert.ok(denied.upgradePrompt.includes('Upgrade to Premium'));
  assert.ok(denied.upgradePromptFa.includes('اشتراک ویژه'));
  assert.equal(denied.resetsAt, '2026-12-31T00:00:00.000Z');

  assert.throws(
    () => service.consume(FREE_USER, 'assistant'),
    (error) => {
      assert.ok(error instanceof AiQuotaError);
      assert.ok(error instanceof EntitlementError);
      assert.equal(isEntitlementError(error), true);
      assert.equal(isAiQuotaError(error), true);
      assert.equal(error.code, 'AI_QUOTA_EXHAUSTED');
      assert.equal(error.reason, 'quota_exhausted');
      assert.equal(error.feature, 'assistant');
      assert.equal(error.tier, 'free');
      assert.equal(error.limit, 5);
      assert.equal(error.used, 5);
      assert.equal(error.remaining, 0);
      assert.equal(error.period, 'day');
      assert.equal(error.periodStart, '2026-12-30T00:00:00.000Z');
      assert.equal(error.periodEnd, '2026-12-31T00:00:00.000Z');
      assert.equal(error.resetsAt, '2026-12-31T00:00:00.000Z');
      assert.ok(typeof error.upgradePrompt === 'string' && error.upgradePrompt.length > 0);
      assert.ok(error.upgradePrompt.includes('Upgrade to Premium'));
      assert.equal(error.upgradePromptFa.includes('اشتراک ویژه'), true);
      assert.match(error.message, /Upgrade to Premium/);
      return true;
    },
  );

  // The failed attempt did not consume an extra unit.
  assert.equal(service.getUsage(FREE_USER, 'assistant').used, 5);

  // Persian locale surfaces the Persian prompt as the message.
  assert.throws(
    () => service.assertAvailable(FREE_USER, 'ai_assistant', { locale: 'fa' }),
    (error) => {
      assert.equal(error.code, 'AI_QUOTA_EXHAUSTED');
      assert.equal(error.locale, 'fa');
      assert.match(error.message, /اشتراک ویژه/);
      return true;
    },
  );

  // Unlimited/uncapped limits avoid exhaustion entirely.
  const { db: db2, service: service2, setConfig } = makeHarness();
  t.after(() => db2.close());
  setConfig('ai_free_assistant_quota', 'unlimited');
  for (let i = 0; i < 8; i += 1) {
    const receipt = service2.consume(FREE_USER, 'assistant');
    assert.equal(receipt.uncapped, true);
    assert.equal(receipt.limit, null);
    assert.equal(receipt.remaining, null);
  }
});

/* -------------------------------------------------------------------------- */
/* 2. Premium-only features blocked for free accounts                         */
/* -------------------------------------------------------------------------- */

test('premium-only AI features are blocked for free accounts and guests with an entitlement error', (t) => {
  const { db, service } = makeHarness();
  t.after(() => db.close());

  for (const feature of ['recipe_generation', 'meal_plan', 'image_recognition']) {
    const decision = service.check(FREE_USER, feature);
    assert.equal(decision.allowed, false, `${feature} should be blocked for free`);
    assert.equal(decision.reason, 'premium_required');
    assert.equal(decision.errorCode, 'AI_PREMIUM_FEATURE_REQUIRED');
    assert.ok(decision.upgradePrompt.includes('Premium'));

    assert.throws(
      () => service.consume(FREE_USER, feature),
      (error) => {
        assert.ok(error instanceof EntitlementError);
        assert.ok(error instanceof AiQuotaError);
        assert.equal(error.code, 'AI_PREMIUM_FEATURE_REQUIRED');
        assert.equal(error.reason, 'premium_required');
        assert.ok(error.upgradePrompt.includes('Premium subscribers only'));
        return true;
      },
    );

    // Guests have no premium entitlement either.
    const guest = service.check(null, feature);
    assert.equal(guest.allowed, false);
    assert.equal(guest.errorCode, 'AI_PREMIUM_FEATURE_REQUIRED');

    // The premium account can use every premium-only feature.
    const premium = service.check(PREMIUM_USER, feature);
    assert.equal(premium.allowed, true, `${feature} should be allowed for premium`);
    assert.equal(premium.tier, 'premium');
    const receipt = service.consume(PREMIUM_USER, feature);
    assert.equal(receipt.used, 1);
    assert.equal(receipt.limit, feature === 'recipe_generation' ? 30 : 20);
  }

  // Free accounts still get their limited free tools.
  assert.equal(service.check(FREE_USER, 'assistant').allowed, true);
  assert.equal(service.check(FREE_USER, 'substitution').allowed, true);
  assert.equal(service.getUsage(FREE_USER, 'substitution').limit, 3);
  // Entitlement aliases resolve to the same canonical feature.
  assert.equal(service.check(FREE_USER, 'ai_assistant').feature, 'assistant');
  assert.equal(service.check(FREE_USER, 'ingredient_substitution').feature, 'substitution');
});

/* -------------------------------------------------------------------------- */
/* 3. Cost aggregation per user / feature / period                            */
/* -------------------------------------------------------------------------- */

test('cost aggregation sums exactly per user, per feature and per period for fixture invocations', (t) => {
  const { db, service } = makeHarness();
  t.after(() => db.close());

  const at = (iso) => new Date(iso);
  service.recordUsage({ userId: FREE_USER, feature: 'assistant', costMicros: 120, tokensIn: 10, tokensOut: 20, at: at('2026-12-30T08:00:00.000Z') });
  service.recordUsage({ userId: FREE_USER, feature: 'assistant', costMicros: 80, tokensIn: 5, tokensOut: 5, at: at('2026-12-30T09:00:00.000Z') });
  service.recordUsage({ userId: FREE_USER, feature: 'substitution', costMicros: 30, tokensIn: 3, tokensOut: 4, at: at('2026-12-30T10:00:00.000Z') });
  service.recordUsage({ userId: PREMIUM_USER, feature: 'assistant', costMicros: 500, tokensIn: 100, tokensOut: 200, at: at('2026-12-30T11:00:00.000Z') });
  service.recordUsage({ userId: PREMIUM_USER, feature: 'recipe_generation', costMicros: 220, tokensIn: 40, tokensOut: 60, at: at('2026-12-30T12:00:00.000Z') });
  service.recordUsage({ userId: PREMIUM_USER, feature: 'recipe_generation', costMicros: 999, tokensIn: 1, tokensOut: 2, at: at('2026-12-31T00:05:00.000Z') });

  const day1 = service.aggregateCost({ period: 'day', at: at('2026-12-30T23:59:59.000Z') });
  assert.equal(day1.totalCostMicros, 950); // 120 + 80 + 30 + 500 + 220
  assert.equal(day1.totalInvocations, 5);
  assert.equal(day1.totalTokensIn, 10 + 5 + 3 + 100 + 40);
  assert.equal(day1.totalTokensOut, 20 + 5 + 4 + 200 + 60);
  assert.equal(day1.byUser[String(FREE_USER)].costMicros, 230);
  assert.equal(day1.byUser[String(FREE_USER)].invocations, 3);
  assert.equal(day1.byUser[String(PREMIUM_USER)].costMicros, 720);
  assert.equal(day1.byUser[String(PREMIUM_USER)].invocations, 2);
  assert.equal(day1.byFeature.assistant.costMicros, 700);
  assert.equal(day1.byFeature.assistant.invocations, 3);
  assert.equal(day1.byFeature.substitution.costMicros, 30);
  assert.equal(day1.byFeature.recipe_generation.costMicros, 220);
  assert.equal(day1.byFeature.recipe_generation.invocations, 1);
  assert.deepEqual(Object.keys(day1.byPeriod), ['2026-12-30']);
  assert.equal(day1.byPeriod['2026-12-30'].costMicros, 950);
  assert.equal(day1.byPeriod['2026-12-30'].periodStart, '2026-12-30T00:00:00.000Z');
  assert.equal(day1.byPeriod['2026-12-30'].periodEnd, '2026-12-31T00:00:00.000Z');
  assert.equal(day1.rows.length, 4); // (free, assistant), (free, substitution), (premium, assistant), (premium, recipe)
  assert.equal(day1.rows.reduce((sum, row) => sum + row.costMicros, 0), 950);

  const day2 = service.aggregateCost({ period: 'day', at: at('2026-12-31T12:00:00.000Z') });
  assert.equal(day2.totalCostMicros, 999);
  assert.equal(day2.totalInvocations, 1);
  assert.deepEqual(Object.keys(day2.byPeriod), ['2026-12-31']);

  const month = service.aggregateCost({ period: 'month', at: at('2026-12-30T12:00:00.000Z') });
  assert.equal(month.totalCostMicros, 1949);
  assert.equal(month.totalInvocations, 6);
  assert.deepEqual(Object.keys(month.byPeriod), ['2026-12']);
  assert.equal(month.byPeriod['2026-12'].costMicros, 1949);

  const all = service.aggregateCost({ all: true });
  assert.equal(all.totalCostMicros, 1949);
  assert.equal(all.totalInvocations, 6);
  assert.deepEqual(Object.keys(all.byPeriod).sort(), ['2026-12-30', '2026-12-31']);

  const byUser = service.aggregateCost({ period: 'day', at: at('2026-12-30T12:00:00.000Z'), userId: FREE_USER });
  assert.equal(byUser.totalCostMicros, 230);
  assert.equal(byUser.totalInvocations, 3);

  const byFeature = service.aggregateCost({ period: 'day', at: at('2026-12-30T12:00:00.000Z'), feature: 'assistant' });
  assert.equal(byFeature.totalCostMicros, 700);
  assert.equal(byFeature.totalInvocations, 3);

  // Recording usage also advances the per-feature quota counters (2 assistant calls here).
  assert.equal(service.getUsage(FREE_USER, 'assistant').used, 2);

  // Direct ai_jobs rows not copied into the ledger are included exactly once.
  db.prepare(
    `INSERT INTO ai_jobs (user_id, type, status, cost_micros, tokens_in, tokens_out, created_at, updated_at)
     VALUES (?, 'assistant', 'succeeded', 111, 7, 9, '2026-12-30T13:00:00.000Z', '2026-12-30T13:00:00.000Z')`,
  ).run(FREE_USER);
  const jobId = Number(db.prepare('SELECT MAX(id) AS id FROM ai_jobs').get().id);
  const withJob = service.aggregateCost({ period: 'day', at: at('2026-12-30T23:00:00.000Z') });
  assert.equal(withJob.totalCostMicros, 950 + 111);
  assert.equal(withJob.totalInvocations, 6);

  // Copying the job into the ledger does not double count it.
  service.recordJob(jobId);
  const afterCopy = service.aggregateCost({ period: 'day', at: at('2026-12-30T23:00:00.000Z') });
  assert.equal(afterCopy.totalCostMicros, 950 + 111);
  assert.equal(afterCopy.totalInvocations, 6);
  assert.equal(service.aggregateCost({ all: true }).totalCostMicros, 1949 + 111);
});

/* -------------------------------------------------------------------------- */
/* 4. Availability flags take effect immediately                              */
/* -------------------------------------------------------------------------- */

test('disabling a feature globally or per tier takes effect on the next invocation without restart', (t) => {
  const { db, service, setConfig } = makeHarness();
  t.after(() => db.close());

  // Baseline: both free and premium can use the assistant.
  assert.equal(service.check(FREE_USER, 'assistant').allowed, true);
  assert.equal(service.check(PREMIUM_USER, 'assistant').allowed, true);
  const before = service.consume(FREE_USER, 'assistant');
  assert.equal(before.used, 1);

  // Global master switch off: same service instance sees it on the next call.
  setConfig('ai_enabled', 'false', 'boolean');
  let decision = service.check(FREE_USER, 'assistant');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'global_disabled');
  assert.equal(decision.errorCode, 'AI_FEATURE_DISABLED');
  expectQuotaError(() => service.consume(FREE_USER, 'assistant'), 'AI_FEATURE_DISABLED');
  assert.equal(service.check(PREMIUM_USER, 'assistant').allowed, false);
  assert.equal(service.check(PREMIUM_USER, 'assistant').reason, 'global_disabled');
  // No counter movement while disabled.
  assert.equal(service.getUsage(FREE_USER, 'assistant').used, 1);

  // Re-enable globally.
  setConfig('ai_enabled', 'true', 'boolean');
  assert.equal(service.check(FREE_USER, 'assistant').allowed, true);

  // Global per-feature switch off (assistant only).
  setConfig('ai_assistant_enabled', 'false', 'boolean');
  decision = service.check(FREE_USER, 'assistant');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'feature_disabled');
  assert.equal(service.check(PREMIUM_USER, 'assistant').reason, 'feature_disabled');
  // Other features are unaffected.
  assert.equal(service.check(FREE_USER, 'substitution').allowed, true);
  setConfig('ai_assistant_enabled', 'true', 'boolean');
  assert.equal(service.check(FREE_USER, 'assistant').allowed, true);

  // Per-tier master switch: free tier disabled, premium tier still allowed.
  setConfig('ai_free_enabled', 'false', 'boolean');
  decision = service.check(FREE_USER, 'assistant');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'tier_disabled');
  assert.equal(decision.errorCode, 'AI_FEATURE_DISABLED');
  assert.equal(service.check(PREMIUM_USER, 'assistant').allowed, true);
  expectQuotaError(() => service.consume(FREE_USER, 'substitution'), 'AI_FEATURE_DISABLED');
  setConfig('ai_free_enabled', 'true', 'boolean');
  assert.equal(service.check(FREE_USER, 'assistant').allowed, true);

  // Per-tier per-feature switch: free assistant disabled, free substitution and premium assistant unaffected.
  setConfig('ai_free_assistant_enabled', 'false', 'boolean');
  decision = service.check(FREE_USER, 'assistant');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'tier_feature_disabled');
  assert.equal(service.check(PREMIUM_USER, 'assistant').allowed, true);
  assert.equal(service.check(FREE_USER, 'substitution').allowed, true);
  setConfig('ai_free_assistant_enabled', 'true', 'boolean');
  assert.equal(service.check(FREE_USER, 'assistant').allowed, true);

  // Per-tier switch can also disable a premium feature for premium accounts only.
  setConfig('ai_premium_recipe_generation_enabled', 'false', 'boolean');
  decision = service.check(PREMIUM_USER, 'recipe_generation');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'tier_feature_disabled');
  assert.equal(service.check(PREMIUM_USER, 'assistant').allowed, true);
  // Free accounts are still blocked with the premium entitlement error.
  assert.equal(service.check(FREE_USER, 'recipe_generation').errorCode, 'AI_PREMIUM_FEATURE_REQUIRED');
  setConfig('ai_premium_recipe_generation_enabled', 'true', 'boolean');
  assert.equal(service.check(PREMIUM_USER, 'recipe_generation').allowed, true);

  // Admin-editable scalar daily limit takes effect immediately too.
  setConfig('ai_free_daily_limit', '1', 'number');
  expectQuotaError(() => service.consume(FREE_USER, 'assistant'), 'AI_QUOTA_EXHAUSTED');
  setConfig('ai_free_daily_limit', '5', 'number');
  assert.equal(service.consume(FREE_USER, 'assistant').used, 2);
});

/* -------------------------------------------------------------------------- */
/* 5. Period boundaries and counter resets                                    */
/* -------------------------------------------------------------------------- */

test('quota counters reset at the configured period boundary', (t) => {
  const { db, service, setNow, setConfig } = makeHarness();
  t.after(() => db.close());

  // Default period is daily. Free substitution limit is 3.
  setNow('2026-12-30T23:59:00.000Z');
  for (let i = 1; i <= 3; i += 1) {
    assert.equal(service.consume(FREE_USER, 'substitution').used, i);
  }
  expectQuotaError(() => service.consume(FREE_USER, 'substitution'), 'AI_QUOTA_EXHAUSTED');

  // One minute later crosses the UTC day boundary: the counter starts fresh.
  setNow('2026-12-31T00:00:00.000Z');
  const fresh = service.check(FREE_USER, 'substitution');
  assert.equal(fresh.allowed, true);
  assert.equal(fresh.used, 0);
  assert.equal(fresh.periodStart, '2026-12-31T00:00:00.000Z');
  assert.equal(fresh.periodEnd, '2027-01-01T00:00:00.000Z');
  const receipt = service.consume(FREE_USER, 'substitution');
  assert.equal(receipt.used, 1);
  assert.equal(receipt.periodStart, '2026-12-31T00:00:00.000Z');

  // Configuring a monthly period makes the counter survive the day boundary
  // and reset on the first of the next month.
  setConfig('ai_quota_period', 'month');
  setNow('2026-12-15T12:00:00.000Z');
  for (let i = 1; i <= 3; i += 1) {
    assert.equal(service.consume(OTHER_FREE_USER, 'substitution').used, i);
  }
  const monthDecision = service.check(OTHER_FREE_USER, 'substitution');
  assert.equal(monthDecision.allowed, false);
  assert.equal(monthDecision.period, 'month');
  assert.equal(monthDecision.periodStart, '2026-12-01T00:00:00.000Z');
  assert.equal(monthDecision.periodEnd, '2027-01-01T00:00:00.000Z');
  assert.equal(monthDecision.resetsAt, '2027-01-01T00:00:00.000Z');

  setNow('2026-12-31T23:59:59.000Z');
  expectQuotaError(() => service.consume(OTHER_FREE_USER, 'substitution'), 'AI_QUOTA_EXHAUSTED');
  setNow('2027-01-01T00:00:00.000Z');
  assert.equal(service.check(OTHER_FREE_USER, 'substitution').used, 0);
  assert.equal(service.consume(OTHER_FREE_USER, 'substitution').used, 1);

  // Per-feature period override beats the global period.
  setNow('2027-01-02T10:00:00.000Z');
  setConfig('ai_assistant_quota_period', 'week');
  const weekDecision = service.check(FREE_USER, 'assistant');
  assert.equal(weekDecision.period, 'week');
  assert.equal(weekDecision.periodStart, '2026-12-28T00:00:00.000Z'); // Monday
  assert.equal(weekDecision.periodEnd, '2027-01-04T00:00:00.000Z');

  // The pure window helper matches for day / week / month / total.
  assert.equal(quotaPeriodKey('day', new Date('2026-12-30T15:00:00.000Z')), '2026-12-30');
  assert.equal(quotaPeriodKey('month', new Date('2026-12-30T15:00:00.000Z')), '2026-12');
  assert.equal(resolvePeriodWindow('week', new Date('2027-01-03T23:00:00.000Z')).startIso, '2026-12-28T00:00:00.000Z');
  assert.equal(resolvePeriodWindow('week', new Date('2027-01-04T00:00:00.000Z')).startIso, '2027-01-04T00:00:00.000Z');
  const total = resolvePeriodWindow('total', new Date('2026-12-30T15:00:00.000Z'));
  assert.equal(total.end, null);
  assert.equal(total.key, 'total');
  assert.equal(total.startIso, '1970-01-01T00:00:00.000Z');
});

/* -------------------------------------------------------------------------- */
/* 6. Validation, aliases and factory                                         */
/* -------------------------------------------------------------------------- */

test('unknown features and periods are rejected with typed errors and factory returns a ready service', (t) => {
  const { db } = makeHarness();
  t.after(() => db.close());

  const service = createAiQuotaService(db);
  assert.ok(service instanceof AiQuotaService);
  assert.deepEqual([...AI_QUOTA_FEATURES], [
    'assistant',
    'recipe_generation',
    'substitution',
    'meal_plan',
    'image_recognition',
  ]);

  assert.throws(
    () => service.check(FREE_USER, 'video_generation'),
    (error) => isEntitlementError(error) && error.code === 'AI_INVALID_FEATURE',
  );
  assert.throws(
    () => service.consume(FREE_USER, 'assistant', { period: 'century' }),
    (error) => isEntitlementError(error) && error.code === 'AI_INVALID_INPUT',
  );
  assert.throws(
    () => service.check('not-a-user', 'assistant'),
    (error) => isEntitlementError(error) && error.code === 'AI_INVALID_INPUT',
  );

  const prompt = buildUpgradePrompt({ feature: 'assistant', tier: 'free', limit: 5, period: 'day' });
  assert.ok(prompt.en.includes('5'));
  assert.ok(prompt.fa.includes('۵') || prompt.fa.includes('5'));
  assert.ok(prompt.fa.includes('اشتراک ویژه'));

  // All availability entries are present and carry reasons.
  const all = service.listAvailability(FREE_USER);
  for (const feature of AI_QUOTA_FEATURES) {
    assert.ok(all[feature]);
    assert.equal(typeof all[feature].allowed, 'boolean');
  }
});
