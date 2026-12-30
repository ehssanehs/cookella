/**
 * Tests for server-side entitlement resolution and enforcement
 * (src/server/domain/billing/entitlements.ts) against the billing repository.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  PLANS,
  PLAN_ENTITLEMENTS,
  PLAN_PRICES,
  STATIC_EXCHANGE_RATES,
} from '../scripts/seed.ts';
import {
  BillingRepository,
} from '../src/server/repositories/billing.repository.ts';
import {
  AI_FEATURES,
  EntitlementError,
  EntitlementService,
  isEntitlementError,
} from '../src/server/domain/billing/entitlements.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function createFixture() {
  const db = new DatabaseSync(':memory:');
  let current = new Date('2026-12-29T10:00:00.000Z');
  const now = () => new Date(current.getTime());
  const repo = new BillingRepository(db, { now });
  const service = new EntitlementService(repo, { now });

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

  return {
    db,
    repo,
    service,
    planIds,
    setNow(iso) {
      current = new Date(iso);
    },
    advance(ms) {
      current = new Date(current.getTime() + ms);
    },
  };
}

function expectEntitlementError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof EntitlementError, `expected EntitlementError, got ${error}`);
    assert.equal(isEntitlementError(error), true);
    assert.equal(error.code, code);
    return true;
  });
}

function subscriptionStatus(db, subscriptionId) {
  const row = db.prepare('SELECT status FROM subscriptions WHERE id = ?').get(subscriptionId);
  return row ? String(row.status) : null;
}

/* -------------------------------------------------------------------------- */
/* 1. Premium recipe visibility                                               */
/* -------------------------------------------------------------------------- */

test('premium recipes are hidden from guests and free accounts and visible to premium accounts', (t) => {
  const { db, repo, service } = createFixture();
  t.after(() => db.close());

  const FREE_USER = 10;
  const PREMIUM_USER = 20;
  const premiumRecipe = { isPremium: true };
  const premiumRecipeRow = { is_premium: 1 };
  const publicRecipe = { isPremium: false, is_premium: 0 };

  // Guests can read public recipes but never premium ones.
  assert.equal(service.resolve(null).tier, 'free');
  assert.equal(service.canAccessPremiumRecipe(null, publicRecipe), true);
  assert.equal(service.canAccessPremiumRecipe(null, premiumRecipe), false);
  assert.equal(service.canAccessPremiumRecipe(undefined, premiumRecipe), false);
  expectEntitlementError(
    () => service.assertPremiumRecipeAccess(null, premiumRecipe),
    'PREMIUM_RECIPE_REQUIRED',
  );

  // Free account: public visible, premium denied.
  const freeSnapshot = service.resolve(FREE_USER);
  assert.equal(freeSnapshot.tier, 'free');
  assert.equal(freeSnapshot.planCode, 'free');
  assert.equal(freeSnapshot.entitlements.premium_recipes.enabled, false);
  assert.equal(service.canAccessPremiumRecipe(FREE_USER, publicRecipe), true);
  assert.equal(service.canAccessPremiumRecipe(FREE_USER, premiumRecipe), false);
  assert.equal(service.canAccessPremiumRecipe(FREE_USER, premiumRecipeRow), false);
  expectEntitlementError(
    () => service.assertPremiumRecipeAccess(FREE_USER, premiumRecipe),
    'PREMIUM_RECIPE_REQUIRED',
  );
  assert.doesNotThrow(() => service.assertPremiumRecipeAccess(FREE_USER, publicRecipe));

  // Premium account: both visible.
  const purchase = repo.purchasePlan(PREMIUM_USER, { planCode: 'premium_monthly' });
  const premiumSnapshot = service.resolve(PREMIUM_USER);
  assert.equal(premiumSnapshot.tier, 'premium');
  assert.equal(premiumSnapshot.planCode, 'premium_monthly');
  assert.equal(premiumSnapshot.subscriptionId, purchase.subscription.id);
  assert.equal(premiumSnapshot.subscriptionStatus, 'active');
  assert.equal(premiumSnapshot.entitlements.premium_recipes.enabled, true);
  assert.equal(service.canAccessPremiumRecipe(PREMIUM_USER, premiumRecipe), true);
  assert.equal(service.canAccessPremiumRecipe(PREMIUM_USER, premiumRecipeRow), true);
  assert.equal(service.canAccessPremiumRecipe(PREMIUM_USER, publicRecipe), true);
  assert.doesNotThrow(() => service.assertPremiumRecipeAccess(PREMIUM_USER, premiumRecipe));

  // Immediate cancellation revokes premium access on the next resolution.
  repo.cancelSubscription(purchase.subscription.id, { immediate: true });
  assert.equal(service.canAccessPremiumRecipe(PREMIUM_USER, premiumRecipe), false);
  assert.equal(service.resolve(PREMIUM_USER).tier, 'free');
  expectEntitlementError(
    () => service.assertPremiumRecipeAccess(PREMIUM_USER, premiumRecipe),
    'PREMIUM_RECIPE_REQUIRED',
  );
});

/* -------------------------------------------------------------------------- */
/* 2. Expiry downgrades entitlements                                          */
/* -------------------------------------------------------------------------- */

test('an expired subscription downgrades entitlements on the next resolution without any client call', (t) => {
  const { db, repo, service, setNow } = createFixture();
  t.after(() => db.close());

  const USER = 10;
  const purchase = repo.purchasePlan(USER, { planCode: 'premium_monthly' });

  // While active the premium plan's stored entitlements apply.
  const active = service.resolve(USER);
  assert.equal(active.tier, 'premium');
  assert.equal(active.planCode, 'premium_monthly');
  assert.equal(active.subscriptionStatus, 'active');
  assert.equal(active.entitlements.premium_recipes.enabled, true);
  assert.equal(active.entitlements.ai_assistant.enabled, true);
  assert.equal(active.entitlements.ai_assistant.limit, 100);
  assert.equal(active.entitlements.recipe_generation.enabled, true);
  assert.equal(active.entitlements.recipe_generation.limit, 30);
  assert.equal(service.canAccessPremiumRecipe(USER, { isPremium: true }), true);
  assert.equal(service.checkAiAccess(USER, 'recipe_generation').allowed, true);
  assert.equal(service.hasFeature(USER, 'meal_planning'), true);

  // Move past the period end. Nothing is called except the next resolution.
  setNow('2027-02-01T00:00:00.000Z');
  const downgraded = service.resolve(USER);

  assert.equal(downgraded.tier, 'free');
  assert.equal(downgraded.planCode, 'free');
  assert.equal(downgraded.subscriptionId, null);
  assert.equal(downgraded.subscriptionStatus, null);
  assert.equal(downgraded.entitlements.premium_recipes.enabled, false);
  assert.equal(downgraded.entitlements.ai_assistant.enabled, true);
  assert.equal(downgraded.entitlements.ai_assistant.limit, 5);
  assert.equal(downgraded.entitlements.recipe_generation.enabled, false);
  assert.equal(downgraded.entitlements.recipe_generation.limit, 0);
  assert.equal(downgraded.entitlements.meal_planning.enabled, false);

  // Enforcement follows immediately.
  assert.equal(service.canAccessPremiumRecipe(USER, { isPremium: true }), false);
  assert.equal(service.canAccessPremiumRecipe(USER, { isPremium: false }), true);
  const ai = service.checkAiAccess(USER, 'recipe_generation');
  assert.equal(ai.allowed, false);
  assert.equal(ai.reason, 'plan_disabled');
  assert.equal(service.checkAiAccess(USER, 'ai_assistant').allowed, true);
  assert.equal(service.checkAiAccess(USER, 'ai_assistant').limit, 5);
  assert.equal(service.canUseAi(USER, 'meal_planning'), false);

  // The expiry transition was persisted and logged exactly once.
  assert.equal(subscriptionStatus(db, purchase.subscription.id), 'expired');
  assert.equal(repo.getSubscription(purchase.subscription.id).canceledAt, null);
  assert.equal(repo.getCurrentSubscription(USER), null);
  const events = repo.listSubscriptionEvents(purchase.subscription.id);
  assert.deepEqual(
    events.map((event) => [event.fromStatus, event.toStatus, event.reason]),
    [
      [null, 'active', 'purchase'],
      ['active', 'expired', 'period_ended'],
    ],
  );

  // Resolving again is stable and does not add duplicate events.
  const again = service.resolve(USER);
  assert.equal(again.tier, 'free');
  assert.equal(repo.listSubscriptionEvents(purchase.subscription.id).length, 2);

  // Invoice history survives expiry.
  assert.equal(repo.billingHistory(USER).length, 1);
});

test('a trialing subscription counts as premium until its trial end, then expires', (t) => {
  const { db, service, repo, setNow } = createFixture();
  t.after(() => db.close());

  const USER = 11;
  const trial = repo.purchasePlan(USER, { planCode: 'premium_monthly', startTrial: true });
  const during = service.resolve(USER);
  assert.equal(during.tier, 'premium');
  assert.equal(during.subscriptionStatus, 'trialing');
  assert.equal(service.canAccessPremiumRecipe(USER, { isPremium: true }), true);

  setNow('2027-01-12T10:00:01.000Z');
  const after = service.resolve(USER);
  assert.equal(after.tier, 'free');
  assert.equal(repo.getSubscription(trial.subscription.id).status, 'expired');
});

/* -------------------------------------------------------------------------- */
/* 3. Server-side, stored-config-only resolution                              */
/* -------------------------------------------------------------------------- */

test('entitlements are computed server-side from stored plan configuration, never from client-supplied state', (t) => {
  const { db, repo, service, planIds } = createFixture();
  t.after(() => db.close());

  const USER = 10;
  const at = new Date('2026-12-29T10:00:00.000Z');

  // Baseline: a free user has no premium access.
  const baseline = service.resolve(USER);
  assert.equal(baseline.tier, 'free');
  assert.equal(baseline.entitlements.premium_recipes.enabled, false);
  assert.equal(service.canAccessPremiumRecipe(USER, { isPremium: true }), false);

  // Forged extra fields on the options object and on the recipe are ignored:
  // the service reads only the user id and the database.
  const forged = service.resolve(USER, {
    at,
    tier: 'premium',
    planCode: 'premium_annual',
    subscriptionStatus: 'active',
    subscriptionId: 999,
    entitlements: {
      premium_recipes: { feature: 'premium_recipes', enabled: true, limit: null, source: 'plan' },
      recipe_generation: { feature: 'recipe_generation', enabled: true, limit: 9999, source: 'plan' },
    },
    features: { premium_recipes: true },
  });
  assert.equal(forged.tier, 'free');
  assert.equal(forged.planCode, 'free');
  assert.equal(forged.subscriptionId, null);
  assert.equal(forged.entitlements.premium_recipes.enabled, false);
  assert.equal(service.canAccessPremiumRecipe(USER, { isPremium: true, tier: 'premium' }, {
    tier: 'premium',
    planCode: 'premium_annual',
  }), false);

  // A client-shaped object in place of a user id cannot select a plan.
  const objectCall = service.resolve({ id: USER, tier: 'premium', planCode: 'premium_annual' });
  assert.equal(objectCall.tier, 'free');
  assert.equal(objectCall.userId, null);
  assert.equal(objectCall.entitlements.premium_recipes.enabled, false);

  // Changing the stored free-plan row changes resolution on the next call,
  // even though the plan's tier is still "free": the entitlement table is the
  // single source of truth.
  repo.setPlanEntitlement(planIds.free, 'premium_recipes', { isEnabled: true, limitValue: null });
  const granted = service.resolve(USER);
  assert.equal(granted.tier, 'free');
  assert.equal(granted.planCode, 'free');
  assert.equal(granted.entitlements.premium_recipes.enabled, true);
  assert.equal(granted.entitlements.premium_recipes.source, 'plan');
  assert.equal(service.canAccessPremiumRecipe(USER, { isPremium: true }), true);

  repo.setPlanEntitlement(planIds.free, 'premium_recipes', { isEnabled: false, limitValue: 0 });
  assert.equal(service.canAccessPremiumRecipe(USER, { isPremium: true }), false);

  // A server-stored per-user override is honoured for that user only.
  db.prepare(
    `INSERT INTO entitlements (plan_id, user_id, feature, is_enabled, limit_value)
     VALUES (NULL, ?, 'premium_recipes', 1, NULL)`,
  ).run(USER);
  const overridden = service.resolve(USER);
  assert.equal(overridden.entitlements.premium_recipes.enabled, true);
  assert.equal(overridden.entitlements.premium_recipes.source, 'user');
  assert.equal(service.canAccessPremiumRecipe(USER, { isPremium: true }), true);
  assert.equal(service.canAccessPremiumRecipe(USER + 1, { isPremium: true }), false);
  db.prepare("DELETE FROM entitlements WHERE user_id = ? AND feature = 'premium_recipes'").run(USER);
  assert.equal(service.canAccessPremiumRecipe(USER, { isPremium: true }), false);

  // Disabling the entitlement on the premium plan itself revokes it for a
  // paying subscriber: plan tier alone never grants access.
  const premiumUser = 20;
  repo.purchasePlan(premiumUser, { planCode: 'premium_monthly' });
  assert.equal(service.canAccessPremiumRecipe(premiumUser, { isPremium: true }), true);
  repo.setPlanEntitlement(planIds.premium_monthly, 'premium_recipes', { isEnabled: false });
  assert.equal(service.resolve(premiumUser).tier, 'premium');
  assert.equal(service.canAccessPremiumRecipe(premiumUser, { isPremium: true }), false);
});

/* -------------------------------------------------------------------------- */
/* 4. AI availability                                                         */
/* -------------------------------------------------------------------------- */

test('AI availability follows plan entitlements, quota limits and runtime switches', (t) => {
  const { db, repo, service, planIds } = createFixture();
  t.after(() => db.close());

  const FREE_USER = 10;
  const PREMIUM_USER = 20;
  repo.purchasePlan(PREMIUM_USER, { planCode: 'premium_monthly' });

  // Free account: only the capped assistant and substitution tools are on.
  const freeAll = service.listAiAccess(FREE_USER);
  assert.deepEqual(Object.keys(freeAll).sort(), [...AI_FEATURES].sort());
  assert.equal(freeAll.ai_assistant.allowed, true);
  assert.equal(freeAll.ai_assistant.limit, 5);
  assert.equal(freeAll.ingredient_substitution.allowed, true);
  assert.equal(freeAll.ingredient_substitution.limit, 3);
  for (const feature of ['recipe_generation', 'meal_planning', 'image_recognition']) {
    assert.equal(freeAll[feature].allowed, false, `${feature} must be denied on free`);
    assert.equal(freeAll[feature].reason, 'plan_disabled');
  }
  expectEntitlementError(() => service.assertAiAccess(FREE_USER, 'recipe_generation'), 'AI_NOT_AVAILABLE');

  // Premium account: every AI tool is allowed with its stored numeric quota.
  const premiumAll = service.listAiAccess(PREMIUM_USER);
  assert.equal(premiumAll.ai_assistant.allowed, true);
  assert.equal(premiumAll.ai_assistant.limit, 100);
  assert.equal(premiumAll.recipe_generation.allowed, true);
  assert.equal(premiumAll.recipe_generation.limit, 30);
  assert.equal(premiumAll.ingredient_substitution.limit, 50);
  assert.equal(premiumAll.meal_planning.limit, 20);
  assert.equal(premiumAll.image_recognition.limit, 20);
  for (const feature of AI_FEATURES) {
    assert.equal(premiumAll[feature].allowed, true, `${feature} must be allowed on premium`);
    assert.equal(service.checkAiAccess(PREMIUM_USER, feature).reason, 'allowed');
  }
  assert.doesNotThrow(() => service.assertAiAccess(PREMIUM_USER, 'recipe_generation'));

  // Guest resolves against the free plan too.
  assert.equal(service.checkAiAccess(null, 'ai_assistant').allowed, true);
  assert.equal(service.checkAiAccess(null, 'recipe_generation').allowed, false);

  // Global runtime switch disables every AI tool, including premium ones.
  repo.setConfigValue('ai_enabled', 'false', 'boolean');
  const globallyOff = service.checkAiAccess(PREMIUM_USER, 'recipe_generation');
  assert.equal(globallyOff.allowed, false);
  assert.equal(globallyOff.reason, 'globally_disabled');
  assert.equal(service.checkAiAccess(FREE_USER, 'ai_assistant').allowed, false);
  repo.setConfigValue('ai_enabled', 'true', 'boolean');
  assert.equal(service.checkAiAccess(PREMIUM_USER, 'recipe_generation').allowed, true);

  // Per-feature runtime switch disables just that tool.
  repo.setConfigValue('ai_recipe_generation_enabled', 'false', 'boolean');
  const featureOff = service.checkAiAccess(PREMIUM_USER, 'recipe_generation');
  assert.equal(featureOff.allowed, false);
  assert.equal(featureOff.reason, 'feature_disabled');
  assert.equal(service.checkAiAccess(PREMIUM_USER, 'meal_planning').allowed, true);
  repo.setConfigValue('ai_recipe_generation_enabled', 'true', 'boolean');
  assert.equal(service.checkAiAccess(PREMIUM_USER, 'recipe_generation').allowed, true);

  // Stored plan configuration controls enabled + limit: enabling generation on
  // free with a zero limit denies it as quota_exhausted; a positive limit
  // allows it with that quota.
  repo.setPlanEntitlement(planIds.free, 'recipe_generation', { isEnabled: true, limitValue: 0 });
  const zeroQuota = service.checkAiAccess(FREE_USER, 'recipe_generation');
  assert.equal(zeroQuota.allowed, false);
  assert.equal(zeroQuota.reason, 'quota_exhausted');
  assert.equal(zeroQuota.limit, 0);

  repo.setPlanEntitlement(planIds.free, 'recipe_generation', { isEnabled: true, limitValue: 2 });
  const granted = service.checkAiAccess(FREE_USER, 'recipe_generation');
  assert.equal(granted.allowed, true);
  assert.equal(granted.reason, 'allowed');
  assert.equal(granted.limit, 2);
  assert.equal(service.canUseAi(FREE_USER, 'recipe_generation'), true);

  // Unknown AI features are rejected rather than silently allowed.
  expectEntitlementError(() => service.checkAiAccess(PREMIUM_USER, 'video_generation'), 'INVALID_INPUT');
});
