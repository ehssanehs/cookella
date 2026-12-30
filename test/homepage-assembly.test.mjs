/**
 * Tests for admin homepage module management and public homepage assembly
 * (src/server/repositories/homepage.repository.ts and
 * src/server/domain/homepage/assembly.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runSeed } from '../scripts/seed.ts';
import { assembleHomepage } from '../src/server/domain/homepage/assembly.ts';
import { AdminAuthorizationError } from '../src/server/domain/admin/permissions.ts';
import {
  HomepageError,
  HomepageRepository,
  isHomepageError,
} from '../src/server/repositories/homepage.repository.ts';
import { listAuditLog } from '../src/server/repositories/audit.repository.ts';

const FIXED_NOW = new Date('2026-06-15T12:00:00.000Z');

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-homepage-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  runSeed({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  return { db, dbPath };
}

function userId(db, email) {
  return Number(db.prepare('SELECT id FROM users WHERE email = ?').get(email).id);
}

function actor(db, email, role) {
  return { id: userId(db, email), role };
}

function moduleKeys(assembly) {
  return assembly.modules.map((module) => module.key);
}

function itemSlugs(items) {
  return items.map((item) => item.slug);
}

test('public homepage assembly reflects seeded modules in configured order for both locales', (t) => {
  const { db } = seededDatabase(t);

  const en = assembleHomepage(db, { locale: 'en', now: FIXED_NOW });
  assert.equal(en.locale, 'en');
  assert.equal(en.direction, 'ltr');
  assert.equal(en.siteName, 'Cookella');
  assert.equal(en.generatedAt, FIXED_NOW.toISOString());
  assert.deepEqual(moduleKeys(en), [
    'hero',
    'featured-cuisines',
    'trending',
    'new',
    'seasonal',
  ]);
  assert.deepEqual(
    en.modules.map((module) => module.position),
    [1, 2, 3, 4, 5],
  );

  const byKey = new Map(en.modules.map((module) => [module.key, module]));
  assert.equal(byKey.get('hero').title, 'Cook with confidence');
  assert.equal(byKey.get('featured-cuisines').title, 'Featured cuisines');
  assert.ok(byKey.get('hero').items.length > 0);
  assert.ok(byKey.get('hero').items.every((item) => item.type === 'recipe'));
  assert.ok(byKey.get('featured-cuisines').items.length > 0);
  assert.ok(
    byKey
      .get('featured-cuisines')
      .items.every((item) => item.type === 'country' && item.recipeCount >= 0),
  );

  // Trending is computed from published recipes by popularity.
  const topTrending = db
    .prepare(
      `SELECT slug FROM recipes
        WHERE status = 'published' AND deleted_at IS NULL
        ORDER BY popularity_score DESC, food_rating_avg DESC, id ASC
        LIMIT 1`,
    )
    .get().slug;
  assert.equal(byKey.get('trending').items[0].slug, topTrending);
  assert.equal(byKey.get('trending').source, 'default');

  // Persian locale: RTL direction, Persian module titles and item names.
  const fa = assembleHomepage(db, { locale: 'fa', now: FIXED_NOW });
  assert.equal(fa.locale, 'fa');
  assert.equal(fa.direction, 'rtl');
  const faByKey = new Map(fa.modules.map((module) => [module.key, module]));
  assert.equal(faByKey.get('hero').title, 'با اطمینان بپزید');
  assert.equal(faByKey.get('featured-cuisines').title, 'آشپزی‌های برگزیده');
  const faRecipe = faByKey.get('trending').items[0];
  const expectedFaName = db
    .prepare('SELECT name_fa FROM recipes WHERE slug = ?')
    .get(faRecipe.slug).name_fa;
  assert.equal(faRecipe.name, expectedFaName);
  assert.equal(fa.direction, 'rtl');

  // Homepage SEO is resolved alongside the modules.
  assert.equal(en.seo.canonicalUrl, 'https://cookella.example/en');
  assert.equal(fa.seo.canonicalUrl, 'https://cookella.example/fa');
});

test('admin module reordering, deactivation, scheduling and edits change the next assembly output', (t) => {
  const { db } = seededDatabase(t);
  const repo = new HomepageRepository(db);
  const editor = actor(db, 'editor@cookella.example', 'editor');

  // Reorder.
  const reordered = repo.reorder(editor, [
    'seasonal',
    'new',
    'hero',
    'featured-cuisines',
    'trending',
  ]);
  assert.deepEqual(
    reordered.map((module) => module.key),
    ['seasonal', 'new', 'hero', 'featured-cuisines', 'trending'],
  );
  assert.deepEqual(
    reordered.map((module) => module.position),
    [1, 2, 3, 4, 5],
  );

  const afterReorder = assembleHomepage(db, { locale: 'en', now: FIXED_NOW });
  assert.deepEqual(moduleKeys(afterReorder), [
    'seasonal',
    'new',
    'hero',
    'featured-cuisines',
    'trending',
  ]);
  // Module order is locale independent.
  assert.deepEqual(moduleKeys(assembleHomepage(db, { locale: 'fa', now: FIXED_NOW })).slice(0, 3), [
    'seasonal',
    'new',
    'hero',
  ]);

  const audit = listAuditLog(db, { action: 'homepage.reorder', entityType: 'homepage_module' });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actorId, editor.id);
  assert.deepEqual(audit[0].afterState[0], { key: 'seasonal', position: 1 });

  // Partial reorder keeps unlisted modules after the listed ones.
  const partial = repo.reorder(editor, ['trending']);
  assert.equal(partial[0].key, 'trending');
  assert.deepEqual(
    partial.map((module) => module.key),
    ['trending', 'seasonal', 'new', 'hero', 'featured-cuisines'],
  );

  // Deactivate.
  repo.update(editor, 'trending', { isActive: false });
  const afterDeactivate = assembleHomepage(db, { locale: 'en', now: FIXED_NOW });
  assert.equal(moduleKeys(afterDeactivate).includes('trending'), false);
  assert.equal(moduleKeys(afterDeactivate).length, 4);
  assert.equal(repo.list({ includeInactive: false }).some((m) => m.key === 'trending'), false);
  assert.equal(repo.list().length, 5);

  // Scheduling window.
  repo.update(editor, 'new', {
    startsAt: '2030-01-01T00:00:00.000Z',
    endsAt: '2030-12-31T23:59:59.999Z',
  });
  assert.equal(
    moduleKeys(assembleHomepage(db, { locale: 'en', now: FIXED_NOW })).includes('new'),
    false,
  );
  assert.equal(
    moduleKeys(
      assembleHomepage(db, { locale: 'en', now: new Date('2030-06-01T00:00:00.000Z') }),
    ).includes('new'),
    true,
  );
  assert.equal(
    moduleKeys(
      assembleHomepage(db, { locale: 'en', now: new Date('2031-01-01T00:00:00.000Z') }),
    ).includes('new'),
    false,
  );

  // Bilingual title/subtitle edits and config limit.
  repo.update(editor, 'seasonal', {
    titleEn: 'Summer cooking',
    titleFa: 'آشپزی تابستانی',
    subtitleEn: 'Ripe now',
    subtitleFa: 'رسیده همین حالا',
  });
  repo.update(editor, 'hero', { config: { limit: 2 } });
  const en = assembleHomepage(db, { locale: 'en', now: FIXED_NOW });
  const fa = assembleHomepage(db, { locale: 'fa', now: FIXED_NOW });
  const enSeasonal = en.modules.find((module) => module.key === 'seasonal');
  const faSeasonal = fa.modules.find((module) => module.key === 'seasonal');
  assert.equal(enSeasonal.title, 'Summer cooking');
  assert.equal(enSeasonal.subtitle, 'Ripe now');
  assert.equal(faSeasonal.title, 'آشپزی تابستانی');
  assert.equal(faSeasonal.subtitle, 'رسیده همین حالا');
  assert.equal(en.modules.find((module) => module.key === 'hero').items.length, 2);

  // Create a new custom module.
  const created = repo.create(editor, {
    key: 'search-prompt',
    kind: 'search_prompt',
    titleEn: 'Find a recipe',
    titleFa: 'یک دستورپخت پیدا کنید',
    position: 0,
  });
  assert.equal(created.key, 'search-prompt');
  assert.equal(created.isActive, true);
  const withNew = assembleHomepage(db, { locale: 'en', now: FIXED_NOW });
  assert.equal(withNew.modules[0].key, 'search-prompt');
  assert.equal(withNew.modules[0].title, 'Find a recipe');
  assert.deepEqual(withNew.modules[0].items, []);
  assert.equal(withNew.modules[0].source, 'empty');

  assert.throws(
    () =>
      repo.create(editor, {
        key: 'search-prompt',
        kind: 'custom',
        titleEn: 'Duplicate',
        titleFa: 'تکراری',
      }),
    (error) => error instanceof HomepageError && error.code === 'MODULE_EXISTS',
  );
});

test('featured overrides configured in admin replace default module items in the configured order', (t) => {
  const { db } = seededDatabase(t);
  const repo = new HomepageRepository(db);
  const editor = actor(db, 'editor@cookella.example', 'editor');

  const recipes = db
    .prepare(
      `SELECT slug, name_en, name_fa FROM recipes
        WHERE status = 'published' AND deleted_at IS NULL
        ORDER BY id ASC LIMIT 3`,
    )
    .all();
  const [first, second, third] = recipes.map((row) => String(row.slug));

  // Pin two recipes onto trending in an order that differs from popularity.
  repo.setFeaturedItems(editor, 'trending', [
    { entityType: 'recipe', entityRef: second },
    { entityType: 'recipe', entityRef: first },
  ]);
  const en = assembleHomepage(db, { locale: 'en', now: FIXED_NOW });
  const trending = en.modules.find((module) => module.key === 'trending');
  assert.equal(trending.source, 'override');
  assert.deepEqual(itemSlugs(trending.items), [second, first]);
  assert.equal(trending.items[0].name, recipes[1].name_en);

  const fa = assembleHomepage(db, { locale: 'fa', now: FIXED_NOW });
  const faTrending = fa.modules.find((module) => module.key === 'trending');
  assert.equal(faTrending.items[0].name, recipes[1].name_fa);

  // Unknown / unpublished recipes are filtered out, order of valid ones kept.
  db.prepare(
    `INSERT INTO recipes (slug, name_en, name_fa, status, deleted_at)
     VALUES ('zz-unpublished-override', 'Draft recipe', 'پیش‌نویس', 'draft', NULL)`,
  ).run();
  repo.setFeaturedItems(editor, 'trending', [
    { entityType: 'recipe', entityRef: 'zz-unpublished-override' },
    { entityType: 'recipe', entityRef: third },
    { entityType: 'recipe', entityRef: 'missing-recipe' },
    { entityType: 'recipe', entityRef: first },
  ]);
  const filtered = assembleHomepage(db, { locale: 'en', now: FIXED_NOW });
  assert.deepEqual(itemSlugs(filtered.modules.find((m) => m.key === 'trending').items), [
    third,
    first,
  ]);

  // Country overrides on featured cuisines.
  const countries = db
    .prepare('SELECT code, slug, name_en FROM countries WHERE is_active = 1 ORDER BY id LIMIT 2')
    .all();
  const countryCodes = countries.map((row) => String(row.code));
  repo.setFeaturedItems(editor, 'featured-cuisines', [
    { entityType: 'country', entityRef: countryCodes[1].toLowerCase() },
    { entityType: 'country', entityRef: countryCodes[0] },
  ]);
  const cuisines = assembleHomepage(db, { locale: 'en', now: FIXED_NOW }).modules.find(
    (module) => module.key === 'featured-cuisines',
  );
  assert.equal(cuisines.source, 'override');
  assert.deepEqual(
    cuisines.items.map((item) => item.code),
    [countryCodes[1], countryCodes[0]],
  );
  assert.equal(cuisines.items[0].name, countries[1].name_en);

  // Category override on hero.
  const category = db.prepare('SELECT slug FROM categories WHERE is_active = 1 ORDER BY id LIMIT 1').get();
  repo.setFeaturedItems(editor, 'hero', [
    { entityType: 'category', entityRef: String(category.slug) },
  ]);
  const hero = assembleHomepage(db, { locale: 'en', now: FIXED_NOW }).modules.find(
    (module) => module.key === 'hero',
  );
  assert.equal(hero.items.length, 1);
  assert.equal(hero.items[0].type, 'category');
  assert.equal(hero.items[0].slug, String(category.slug));

  // Clearing the overrides returns the module to its computed defaults.
  repo.setFeaturedItems(editor, 'trending', []);
  const cleared = assembleHomepage(db, { locale: 'en', now: FIXED_NOW }).modules.find(
    (module) => module.key === 'trending',
  );
  assert.equal(cleared.source, 'default');
  const defaultTop = db
    .prepare(
      `SELECT slug FROM recipes
        WHERE status = 'published' AND deleted_at IS NULL
        ORDER BY popularity_score DESC, food_rating_avg DESC, id ASC
        LIMIT 1`,
    )
    .get().slug;
  assert.equal(cleared.items[0].slug, defaultTop);

  // Overrides persist across repository instances and are audited.
  const freshRepo = new HomepageRepository(db);
  assert.deepEqual(
    freshRepo.listFeaturedItems('featured-cuisines').map((item) => item.entityRef),
    [countryCodes[1].toLowerCase(), countryCodes[0]],
  );
  const audit = listAuditLog(db, { action: 'homepage.featured.update' });
  assert.ok(audit.length >= 4);
  assert.ok(audit.every((entry) => entry.actorId === editor.id));
});

test('unauthorized roles cannot change homepage modules or featured items', (t) => {
  const { db } = seededDatabase(t);
  const repo = new HomepageRepository(db);
  const writer = actor(db, 'editor@cookella.example', 'editor');
  const slug = String(
    db.prepare("SELECT slug FROM recipes WHERE status = 'published' ORDER BY id LIMIT 1").get()
      .slug,
  );

  const before = repo.list();
  const auditBefore = listAuditLog(db, { entityType: 'homepage_module' }).length;

  const forbidden = [
    actor(db, 'moderator@cookella.example', 'moderator'),
    actor(db, 'translator@cookella.example', 'translator'),
    { id: 999, role: 'support' },
    { id: 999, role: 'creator_manager' },
    { id: 999, role: 'creator' },
    { id: 999, role: 'user' },
    null,
  ];

  for (const candidate of forbidden) {
    assert.throws(
      () => repo.reorder(candidate, ['trending']),
      (error) => error instanceof AdminAuthorizationError && error.code === 'FORBIDDEN',
    );
    assert.throws(
      () => repo.update(candidate, 'hero', { isActive: false }),
      (error) => error instanceof AdminAuthorizationError,
    );
    assert.throws(
      () => repo.setFeaturedItems(candidate, 'trending', [{ entityType: 'recipe', entityRef: slug }]),
      (error) => error instanceof AdminAuthorizationError,
    );
    assert.throws(
      () =>
        repo.create(candidate, {
          key: 'hacked-module',
          kind: 'custom',
          titleEn: 'Hacked',
          titleFa: 'هک',
        }),
      (error) => error instanceof AdminAuthorizationError,
    );
  }

  assert.deepEqual(
    repo.list().map((module) => [module.key, module.position, module.isActive]),
    before.map((module) => [module.key, module.position, module.isActive]),
  );
  assert.equal(repo.get('hero').titleEn, before.find((m) => m.key === 'hero').titleEn);
  assert.equal(repo.listFeaturedItems().length, 0);
  assert.equal(repo.get('hacked-module'), undefined);
  assert.equal(listAuditLog(db, { entityType: 'homepage_module' }).length, auditBefore);

  // Validation failures are typed and do not write.
  assert.throws(
    () => repo.reorder(writer, ['hero', 'hero']),
    (error) => isHomepageError(error) && error.code === 'INVALID_REORDER',
  );
  assert.throws(
    () => repo.reorder(writer, ['does-not-exist']),
    (error) => error instanceof HomepageError && error.code === 'INVALID_REORDER',
  );
  assert.throws(
    () => repo.update(writer, 'hero', { titleEn: '   ' }),
    (error) => error instanceof HomepageError && error.code === 'INVALID_TITLE',
  );
  assert.throws(
    () =>
      repo.update(writer, 'hero', {
        startsAt: '2030-02-01T00:00:00.000Z',
        endsAt: '2030-01-01T00:00:00.000Z',
      }),
    (error) => error instanceof HomepageError && error.code === 'INVALID_DATE',
  );
  assert.throws(
    () =>
      repo.setFeaturedItems(writer, 'trending', [
        { entityType: 'recipe', entityRef: slug },
        { entityType: 'recipe', entityRef: slug },
      ]),
    (error) => error instanceof HomepageError && error.code === 'INVALID_ITEMS',
  );
  assert.throws(
    () => repo.update(writer, 'missing-module', { isActive: false }),
    (error) => error instanceof HomepageError && error.code === 'MODULE_NOT_FOUND',
  );
  assert.equal(repo.listFeaturedItems().length, 0);
});
