/**
 * Canonical description of the Cookella schema as produced by the eight
 * versioned migrations in `src/db/migrations/`.
 *
 * Tests and tooling import these constants to check that a freshly migrated
 * database contains exactly the expected tables, and that every migration
 * file is accounted for. No SQL is executed from this module.
 */

/** Migrations in the order they must be applied. */
export const MIGRATION_FILES = [
  '0001_core_identity_taxonomy.sql',
  '0002_recipes.sql',
  '0003_ratings_reviews_reports.sql',
  '0004_cookbook_shopping_history.sql',
  '0005_billing_entitlements.sql',
  '0006_ai_quotas_config.sql',
  '0007_notifications_audit_analytics.sql',
  '0008_cms_seo_versioning.sql',
] as const;

/** Every application table created by the migrations, grouped by concern. */
export const COOKELLA_TABLES = [
  // 0001 core identity and taxonomy
  'users',
  'sessions',
  'tokens',
  'user_preferences',
  'consents',
  'countries',
  'regions',
  'categories',
  'tags',
  // 0002 recipes
  'recipes',
  'recipe_translations',
  'ingredients',
  'steps',
  'recipe_tags',
  // 0003 ratings, reviews, reports, submissions
  'ratings',
  'reviews',
  'reports',
  'submissions',
  // 0004 cookbook, shopping, history
  'favorites',
  'collections',
  'collection_items',
  'notes',
  'cooking_history',
  'shopping_lists',
  'shopping_list_items',
  // 0005 billing and entitlements
  'plans',
  'plan_prices',
  'subscriptions',
  'coupons',
  'invoices',
  'coupon_usage',
  'entitlements',
  // 0006 AI jobs, quotas, config
  'ai_jobs',
  'quotas',
  'config',
  // 0007 notifications, outbox, audit, analytics
  'notifications',
  'outbox',
  'audit_log',
  'analytics_events',
  // 0008 CMS, SEO, versioning
  'homepage_modules',
  'seo_metadata',
  'versions',
  'corrections',
  'food_safety_content',
] as const;

/** Bookkeeping table created by the migrator itself, not by a migration file. */
export const MIGRATOR_BOOKKEEPING_TABLE = 'schema_migrations' as const;

export type CookellaTable = (typeof COOKELLA_TABLES)[number];
