/**
 * Server-side entitlement resolution and enforcement (PRD sections 14, 32).
 *
 * Every decision is computed from rows stored in SQLite: the user's current
 * subscription selects a plan, the plan's rows in `entitlements` define which
 * features are enabled and their numeric limits, and optional per-user rows
 * override the plan. No method accepts a tier, plan, feature set or quota from
 * the caller; a request only supplies the authenticated user id. Callers
 * therefore cannot claim premium access by sending client state.
 *
 * Lapsed subscriptions are synchronised before each resolution so an expired
 * subscription downgrades to the free plan on the very next check.
 */
import type { BillingRepository, SubscriptionStatus, PlanTier } from '../../repositories/billing.repository.ts';
import { EntitlementError, isEntitlementError } from './errors.ts';

export { EntitlementError, isEntitlementError };

/** AI tools governed by the `ai_*` feature switches in `config`. */
export const AI_FEATURES = [
  'ai_assistant',
  'recipe_generation',
  'ingredient_substitution',
  'meal_planning',
  'image_recognition',
] as const;

export type AiFeature = (typeof AI_FEATURES)[number];

/** Maps each AI entitlement feature to its `config` availability switch. */
export const AI_FEATURE_CONFIG_KEYS: Readonly<Record<AiFeature, string>> = {
  ai_assistant: 'ai_assistant_enabled',
  recipe_generation: 'ai_recipe_generation_enabled',
  ingredient_substitution: 'ai_substitution_enabled',
  meal_planning: 'ai_meal_planning_enabled',
  image_recognition: 'ai_image_recognition_enabled',
};

/** Master switch for every AI tool. */
export const AI_MASTER_CONFIG_KEY = 'ai_enabled';

export type EntitlementSource = 'plan' | 'user' | 'default';

export interface ResolvedEntitlement {
  readonly feature: string;
  readonly enabled: boolean;
  /** Maximum uses per quota period; `null` means enabled without a cap. */
  readonly limit: number | null;
  readonly source: EntitlementSource;
}

export interface EntitlementSnapshot {
  readonly userId: number | null;
  readonly planCode: string;
  readonly tier: PlanTier;
  readonly subscriptionId: number | null;
  readonly subscriptionStatus: SubscriptionStatus | null;
  readonly currentPeriodEnd: string | null;
  readonly entitlements: Readonly<Record<string, ResolvedEntitlement>>;
  readonly resolvedAt: string;
}

export type AiAccessReason =
  | 'allowed'
  | 'globally_disabled'
  | 'feature_disabled'
  | 'plan_disabled'
  | 'quota_exhausted';

export interface AiAccessDecision {
  readonly allowed: boolean;
  readonly feature: string;
  readonly reason: AiAccessReason;
  readonly enabled: boolean;
  readonly limit: number | null;
  readonly planCode: string;
  readonly tier: PlanTier;
}

/** Reference to a recipe; accepts row-style (`is_premium`) and camelCase shapes. */
export interface PremiumRecipeRef {
  readonly isPremium?: boolean | number;
  readonly is_premium?: boolean | number;
}

export type PremiumRecipeInput = boolean | PremiumRecipeRef;

export interface EntitlementResolveOptions {
  /** Evaluation time; defaults to the service clock. */
  readonly at?: Date;
}

export interface EntitlementServiceOptions {
  readonly now?: () => Date;
}

/** Conservative fallback used only when the database has no free plan. */
const FALLBACK_FREE_RULES: ReadonlyArray<{
  feature: string;
  enabled: boolean;
  limit: number | null;
}> = [
  { feature: 'premium_recipes', enabled: false, limit: 0 },
  { feature: 'ai_assistant', enabled: false, limit: 0 },
  { feature: 'recipe_generation', enabled: false, limit: 0 },
  { feature: 'ingredient_substitution', enabled: false, limit: 0 },
  { feature: 'meal_planning', enabled: false, limit: 0 },
  { feature: 'image_recognition', enabled: false, limit: 0 },
  { feature: 'shopping_lists', enabled: true, limit: null },
  { feature: 'offline_cooking', enabled: true, limit: null },
];

const AI_FEATURE_SET: ReadonlySet<string> = new Set(AI_FEATURES);
const DISABLED_ENTITLEMENT: ResolvedEntitlement = {
  feature: '',
  enabled: false,
  limit: 0,
  source: 'default',
};

function isValidUserId(userId: unknown): userId is number {
  return typeof userId === 'number' && Number.isInteger(userId) && userId > 0;
}

function recipeIsPremium(recipe: PremiumRecipeInput): boolean {
  if (typeof recipe === 'boolean') return recipe;
  if (recipe === null || recipe === undefined) return false;
  return Boolean(recipe.isPremium ?? recipe.is_premium);
}

/** Parses a stored boolean config value; absent values keep the fallback. */
function configFlag(raw: string | null, fallback: boolean): boolean {
  if (raw === null) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (['false', '0', 'off', 'no', 'disabled'].includes(normalized)) return false;
  if (['true', '1', 'on', 'yes', 'enabled'].includes(normalized)) return true;
  return fallback;
}

export class EntitlementService {
  private readonly repository: BillingRepository;
  private readonly clock: () => Date;

  constructor(repository: BillingRepository, options: EntitlementServiceOptions = {}) {
    this.repository = repository;
    this.clock = options.now ?? (() => new Date());
  }

  /**
   * Resolves the complete entitlement set for a user (or a guest when
   * `userId` is null). The result is derived exclusively from stored plan and
   * subscription rows; no client-supplied tier, plan or feature state is read.
   */
  resolve(
    userId: number | null | undefined,
    options: EntitlementResolveOptions = {},
  ): EntitlementSnapshot {
    const at = options.at ?? this.clock();
    const resolvedAt = at.toISOString();
    const effectiveUserId = isValidUserId(userId) ? userId : null;

    let subscription = null;
    if (effectiveUserId !== null) {
      // Persist lapsed periods first so an expired subscription downgrades on
      // this very resolution.
      this.repository.syncExpirations(at);
      subscription = this.repository.getCurrentSubscription(effectiveUserId, at);
    }

    let planCode = 'free';
    let tier: PlanTier = 'free';
    let rules: Array<{
      feature: string;
      enabled: boolean;
      limit: number | null;
      source: EntitlementSource;
    }> = [];

    if (subscription) {
      const plan = this.repository.getPlanById(subscription.planId);
      if (plan) {
        planCode = plan.code;
        tier = plan.tier;
        rules = this.repository.getPlanEntitlements(plan.id).map((rule) => ({
          feature: rule.feature,
          enabled: rule.isEnabled,
          limit: rule.limitValue,
          source: 'plan' as const,
        }));
      }
    } else {
      const freePlan = this.repository.getPlanByCode('free');
      if (freePlan) {
        planCode = freePlan.code;
        tier = freePlan.tier;
        rules = this.repository.getPlanEntitlements(freePlan.id).map((rule) => ({
          feature: rule.feature,
          enabled: rule.isEnabled,
          limit: rule.limitValue,
          source: 'plan' as const,
        }));
      }
    }

    const map: Record<string, ResolvedEntitlement> = {};
    for (const rule of rules) {
      map[rule.feature] = {
        feature: rule.feature,
        enabled: rule.enabled,
        limit: rule.limit,
        source: rule.source,
      };
    }

    // Per-user stored overrides apply on top of the plan configuration.
    if (effectiveUserId !== null) {
      for (const rule of this.repository.getUserEntitlements(effectiveUserId)) {
        map[rule.feature] = {
          feature: rule.feature,
          enabled: rule.isEnabled,
          limit: rule.limitValue,
          source: 'user',
        };
      }
    }

    if (Object.keys(map).length === 0) {
      for (const rule of FALLBACK_FREE_RULES) {
        map[rule.feature] = {
          feature: rule.feature,
          enabled: rule.enabled,
          limit: rule.limit,
          source: 'default',
        };
      }
    }

    // Guarantee every governed feature resolves to an explicit decision.
    const requiredFeatures = ['premium_recipes', ...AI_FEATURES];
    for (const feature of requiredFeatures) {
      if (!Object.prototype.hasOwnProperty.call(map, feature)) {
        map[feature] = { ...DISABLED_ENTITLEMENT, feature };
      }
    }

    return {
      userId: effectiveUserId,
      planCode,
      tier,
      subscriptionId: subscription ? subscription.id : null,
      subscriptionStatus: subscription ? subscription.status : null,
      currentPeriodEnd: subscription ? subscription.currentPeriodEnd : null,
      entitlements: map,
      resolvedAt,
    };
  }

  /** Resolved rule for one feature; unknown features are disabled. */
  getFeature(
    userId: number | null | undefined,
    feature: string,
    options: EntitlementResolveOptions = {},
  ): ResolvedEntitlement {
    const snapshot = this.resolve(userId, options);
    const entry = snapshot.entitlements[feature];
    if (entry) return entry;
    return { ...DISABLED_ENTITLEMENT, feature };
  }

  /** True when the stored plan configuration enables `feature` for the user. */
  hasFeature(
    userId: number | null | undefined,
    feature: string,
    options: EntitlementResolveOptions = {},
  ): boolean {
    return this.getFeature(userId, feature, options).enabled;
  }

  /** Numeric limit for `feature`, or null when the feature is uncapped. */
  getLimit(
    userId: number | null | undefined,
    feature: string,
    options: EntitlementResolveOptions = {},
  ): number | null {
    return this.getFeature(userId, feature, options).limit;
  }

  /**
   * Premium recipe visibility: public recipes are always visible; premium
   * recipes require the `premium_recipes` entitlement on the caller's current
   * server-resolved plan. Guests and free accounts are denied.
   */
  canAccessPremiumRecipe(
    userId: number | null | undefined,
    recipe: PremiumRecipeInput,
    options: EntitlementResolveOptions = {},
  ): boolean {
    if (!recipeIsPremium(recipe)) return true;
    if (!isValidUserId(userId)) return false;
    const snapshot = this.resolve(userId, options);
    const entry = snapshot.entitlements.premium_recipes;
    return entry !== undefined && entry.enabled;
  }

  /** Throws {@link EntitlementError} (`PREMIUM_RECIPE_REQUIRED`) when denied. */
  assertPremiumRecipeAccess(
    userId: number | null | undefined,
    recipe: PremiumRecipeInput,
    options: EntitlementResolveOptions = {},
  ): void {
    if (!this.canAccessPremiumRecipe(userId, recipe, options)) {
      throw new EntitlementError(
        'PREMIUM_RECIPE_REQUIRED',
        'This recipe is available to premium subscribers only.',
      );
    }
  }

  private checkAiAgainst(
    snapshot: EntitlementSnapshot,
    feature: AiFeature,
  ): AiAccessDecision {
    const entry = snapshot.entitlements[feature] ?? {
      ...DISABLED_ENTITLEMENT,
      feature,
    };
    const base = {
      feature,
      enabled: entry.enabled,
      limit: entry.limit,
      planCode: snapshot.planCode,
      tier: snapshot.tier,
    };

    // Global and per-feature availability switches live in `config`.
    if (!configFlag(this.repository.getConfigValue(AI_MASTER_CONFIG_KEY), true)) {
      return { ...base, allowed: false, reason: 'globally_disabled' };
    }
    if (!configFlag(this.repository.getConfigValue(AI_FEATURE_CONFIG_KEYS[feature]), true)) {
      return { ...base, allowed: false, reason: 'feature_disabled' };
    }
    if (!entry.enabled) {
      return { ...base, allowed: false, reason: 'plan_disabled' };
    }
    if (entry.limit !== null && entry.limit <= 0) {
      return { ...base, allowed: false, reason: 'quota_exhausted' };
    }
    return { ...base, allowed: true, reason: 'allowed' };
  }

  /**
   * AI availability for one tool: requires the feature to be enabled by the
   * user's server-resolved plan, a positive limit (or uncapped), and both the
   * global and per-feature runtime switches to be on.
   */
  checkAiAccess(
    userId: number | null | undefined,
    feature: string,
    options: EntitlementResolveOptions = {},
  ): AiAccessDecision {
    if (!AI_FEATURE_SET.has(feature)) {
      throw new EntitlementError('INVALID_INPUT', `Unknown AI feature: ${feature}`);
    }
    const snapshot = this.resolve(userId, options);
    return this.checkAiAgainst(snapshot, feature as AiFeature);
  }

  /** True when {@link checkAiAccess} would allow the call. */
  canUseAi(
    userId: number | null | undefined,
    feature: string,
    options: EntitlementResolveOptions = {},
  ): boolean {
    return this.checkAiAccess(userId, feature, options).allowed;
  }

  /** Throws {@link EntitlementError} (`AI_NOT_AVAILABLE`) when denied. */
  assertAiAccess(
    userId: number | null | undefined,
    feature: string,
    options: EntitlementResolveOptions = {},
  ): AiAccessDecision {
    const decision = this.checkAiAccess(userId, feature, options);
    if (!decision.allowed) {
      throw new EntitlementError(
        'AI_NOT_AVAILABLE',
        `AI feature ${feature} is not available (${decision.reason}).`,
      );
    }
    return decision;
  }

  /** Availability of every AI tool for the user, sharing one resolution. */
  listAiAccess(
    userId: number | null | undefined,
    options: EntitlementResolveOptions = {},
  ): Record<AiFeature, AiAccessDecision> {
    const snapshot = this.resolve(userId, options);
    const result = {} as Record<AiFeature, AiAccessDecision>;
    for (const feature of AI_FEATURES) {
      result[feature] = this.checkAiAgainst(snapshot, feature);
    }
    return result;
  }
}
