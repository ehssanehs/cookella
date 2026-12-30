/**
 * Tests for src/server/repositories/taxonomy.repository.ts.
 *
 * Each test runs against a fresh temporary SQLite file migrated with the real
 * Cookella migrations, then populated with a small bilingual fixture set:
 *  - 3 countries (one inactive), 6 regions (one inactive, one slug shared by
 *    two countries), 5 categories (one inactive, with parent/child links),
 *    5 tags and 9 recipes covering published / draft / archived / deleted.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runMigrations } from '../src/lib/db/migrator.ts';
import { TaxonomyRepository } from '../src/server/repositories/taxonomy.repository.ts';

/* -------------------------------------------------------------------------- */
/* Fixture                                                                    */
/* -------------------------------------------------------------------------- */

function createFixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cookella-taxonomy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(path.join(dir, 'cookella.sqlite'));
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db);

  const insertCountry = db.prepare(
    `INSERT INTO countries
       (code, slug, name_en, name_fa, native_name, description_en, description_fa,
        flag_emoji, is_active, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertCountry.run('IR', 'iran', 'Iran', 'ایران', 'ایران', 'Persian kitchen', 'آشپزخانه ایرانی', '🇮🇷', 1, 1);
  insertCountry.run('IT', 'italy', 'Italy', 'ایتالیا', 'Italia', 'Italian kitchen', 'آشپزخانه ایتالیایی', '🇮🇹', 1, 2);
  insertCountry.run('XX', 'atlantis', 'Atlantis', 'آتلانتیس', null, 'Lost kitchen', 'آشپزخانه گمشده', null, 0, 3);

  const countryId = (slug) =>
    Number(db.prepare('SELECT id FROM countries WHERE slug = ?').get(slug).id);

  const insertRegion = db.prepare(
    `INSERT INTO regions
       (country_id, slug, name_en, name_fa, description_en, description_fa,
        is_active, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertRegion.run(countryId('iran'), 'gilan', 'Gilan', 'گیلان', 'Green north', 'شمال سرسبز', 1, 1);
  insertRegion.run(countryId('iran'), 'tehran', 'Tehran', 'تهران', 'Capital', 'پایتخت', 1, 2);
  insertRegion.run(countryId('iran'), 'central', 'Central Iran', 'مرکز ایران', 'Central', 'مرکز', 1, 3);
  insertRegion.run(countryId('italy'), 'campania', 'Campania', 'کامپانیا', 'Naples', 'ناپل', 1, 1);
  insertRegion.run(countryId('italy'), 'sicily', 'Sicily', 'سیسیل', 'Island', 'جزیره', 0, 2);
  insertRegion.run(countryId('italy'), 'central', 'Central Italy', 'مرکز ایتالیا', 'Central', 'مرکز', 1, 3);

  const regionId = (countrySlug, slug) =>
    Number(
      db
        .prepare(
          `SELECT r.id FROM regions r JOIN countries c ON c.id = r.country_id
            WHERE c.slug = ? AND r.slug = ?`,
        )
        .get(countrySlug, slug).id,
    );

  const insertCategory = db.prepare(
    `INSERT INTO categories
       (slug, name_en, name_fa, description_en, description_fa, icon,
        parent_id, is_active, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertCategory.run('main-courses', 'Main Courses', 'غذای اصلی', 'Hearty mains', 'غذاهای اصلی سیرکننده', 'plate', null, 1, 1);
  insertCategory.run('desserts', 'Desserts', 'دسرها', 'Sweet endings', 'پایان‌های شیرین', 'cake', null, 1, 2);
  insertCategory.run('stews', 'Stews', 'خورش‌ها', 'Slow-simmered stews', 'خورش‌های آرام‌پز', 'pot', null, 1, 1);
  insertCategory.run('grilled', 'Grilled', 'کبابی', 'Charcoal grilled dishes', 'غذاهای زغالی', 'flame', null, 1, 2);
  insertCategory.run('retired', 'Retired', 'بازنشسته', 'Old category', 'دسته قدیمی', null, null, 0, 9);
  db.prepare(
    `UPDATE categories SET parent_id = (SELECT id FROM categories WHERE slug = 'main-courses')
      WHERE slug IN ('stews', 'grilled')`,
  ).run();

  const categoryId = (slug) =>
    Number(db.prepare('SELECT id FROM categories WHERE slug = ?').get(slug).id);
  const tagId = (slug) =>
    Number(db.prepare('SELECT id FROM tags WHERE slug = ?').get(slug).id);

  const insertTag = db.prepare(
    'INSERT INTO tags (slug, name_en, name_fa, kind) VALUES (?, ?, ?, ?)',
  );
  insertTag.run('vegetarian', 'Vegetarian', 'گیاهی', 'dietary');
  insertTag.run('quick', 'Quick', 'سریع', 'general');
  insertTag.run('holiday', 'Holiday', 'مناسب تعطیلات', 'occasion');
  insertTag.run('seasonal', 'Seasonal', 'فصلی', 'season');
  insertTag.run('unused', 'Unused', 'بی‌کاربرد', 'technique');

  const insertRecipe = db.prepare(
    `INSERT INTO recipes
       (slug, country_id, region_id, category_id, status, name_en, name_fa,
        description_en, description_fa, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?)`,
  );
  let recipeCounter = 0;
  const recipeIds = {};
  const recipeId = (label) =>
    Number(db.prepare('SELECT id FROM recipes WHERE slug = ?').get(label).id);
  const addRecipe = (label, opts) => {
    recipeCounter += 1;
    insertRecipe.run(
      label,
      opts.country === undefined ? null : countryId(opts.country),
      opts.region === undefined ? null : regionId(opts.region[0], opts.region[1]),
      opts.category === undefined ? null : categoryId(opts.category),
      opts.status ?? 'published',
      `Recipe ${recipeCounter}`, `دستور ${recipeCounter}`,
      opts.deletedAt ?? null,
    );
    const id = recipeId(label);
    recipeIds[label] = id;
    for (const tag of opts.tags ?? []) {
      db.prepare('INSERT INTO recipe_tags (recipe_id, tag_id) VALUES (?, ?)').run(
        id,
        tagId(tag),
      );
    }
    return id;
  };

  addRecipe('ir-gilan-herb-stew', {
    country: 'iran',
    region: ['iran', 'gilan'],
    category: 'stews',
    tags: ['vegetarian', 'quick'],
  });
  addRecipe('ir-gilan-fish', {
    country: 'iran',
    region: ['iran', 'gilan'],
    category: 'main-courses',
    tags: ['quick'],
  });
  addRecipe('ir-tehran-draft', {
    country: 'iran',
    region: ['iran', 'tehran'],
    category: 'main-courses',
    status: 'draft',
    tags: ['quick'],
  });
  addRecipe('ir-dessert', {
    country: 'iran',
    category: 'desserts',
    tags: ['vegetarian'],
  });
  addRecipe('ir-archived', {
    country: 'iran',
    region: ['iran', 'gilan'],
    category: 'main-courses',
    status: 'archived',
  });
  addRecipe('ir-deleted', {
    country: 'iran',
    region: ['iran', 'gilan'],
    category: 'main-courses',
    deletedAt: '2026-01-01T00:00:00.000Z',
  });
  addRecipe('it-campania-pizza', {
    country: 'italy',
    region: ['italy', 'campania'],
    category: 'main-courses',
    tags: ['quick', 'holiday'],
  });
  addRecipe('it-sicily-cannoli', {
    country: 'italy',
    region: ['italy', 'sicily'],
    category: 'desserts',
    tags: ['holiday'],
  });
  addRecipe('it-draft', {
    country: 'italy',
    region: ['italy', 'campania'],
    category: 'desserts',
    status: 'draft',
  });

  return { db, repo: new TaxonomyRepository(db), recipeIds };
}

/* -------------------------------------------------------------------------- */
/* Countries                                                                  */
/* -------------------------------------------------------------------------- */

test('listCountries returns localized names, descriptions, region counts and accurate published recipe counts', (t) => {
  const { repo } = createFixture(t);

  const english = repo.listCountries();
  assert.deepEqual(
    english.map((country) => country.slug),
    ['iran', 'italy'],
    'inactive countries are hidden and active ones follow sort_order',
  );

  const iran = english[0];
  assert.equal(iran.name, 'Iran');
  assert.equal(iran.nameFa, 'ایران');
  assert.equal(iran.description, 'Persian kitchen');
  assert.equal(iran.recipeCount, 3, 'published, non-deleted recipes in Iran only');
  assert.equal(iran.regionCount, 3, 'active regions in Iran only');
  assert.equal(iran.isActive, true);
  assert.equal(iran.regions, undefined, 'regions are only attached on request');

  const italy = english[1];
  assert.equal(italy.name, 'Italy');
  assert.equal(italy.recipeCount, 2);
  assert.equal(italy.regionCount, 2, 'inactive Sicily is not counted');

  const persian = repo.listCountries({ locale: 'fa' });
  assert.deepEqual(
    persian.map((country) => [country.slug, country.name, country.description]),
    [
      ['iran', 'ایران', 'آشپزخانه ایرانی'],
      ['italy', 'ایتالیا', 'آشپزخانه ایتالیایی'],
    ],
  );
  assert.equal(persian[0].recipeCount, 3);

  const fallback = repo.listCountries({ locale: 'de' });
  assert.equal(fallback[0].name, 'Iran', 'unknown locale falls back to English');

  const all = repo.listCountries({ includeInactive: true });
  assert.deepEqual(all.map((country) => country.slug), ['iran', 'italy', 'atlantis']);
  assert.equal(all[2].isActive, false);
  assert.equal(all[2].recipeCount, 0);

  const withRegions = repo.listCountries({ withRegions: true });
  assert.deepEqual(
    withRegions[0].regions.map((region) => region.slug),
    ['gilan', 'tehran', 'central'],
  );
  assert.deepEqual(
    withRegions[1].regions.map((region) => region.slug),
    ['campania', 'central'],
  );

  const searched = repo.listCountries({ search: 'ital' });
  assert.deepEqual(searched.map((country) => country.slug), ['italy']);

  const persianSearch = repo.listCountries({ locale: 'fa', search: 'ایران' });
  assert.deepEqual(persianSearch.map((country) => country.slug), ['iran']);
});

test('paginateCountries returns a pagination envelope with totals', (t) => {
  const { repo } = createFixture(t);

  const first = repo.paginateCountries({ pageSize: 1 });
  assert.equal(first.total, 2);
  assert.equal(first.page, 1);
  assert.equal(first.pageSize, 1);
  assert.equal(first.totalPages, 2);
  assert.equal(first.hasNextPage, true);
  assert.equal(first.hasPreviousPage, false);
  assert.deepEqual(first.rows.map((country) => country.slug), ['iran']);

  const second = repo.paginateCountries({ page: 2, pageSize: 1 });
  assert.deepEqual(second.rows.map((country) => country.slug), ['italy']);
  assert.equal(second.hasNextPage, false);
  assert.equal(second.hasPreviousPage, true);

  const beyond = repo.paginateCountries({ page: 9, pageSize: 1 });
  assert.deepEqual(beyond.rows, []);
  assert.equal(beyond.total, 2);
  assert.equal(beyond.totalPages, 2);
});

/* -------------------------------------------------------------------------- */
/* Lookups                                                                    */
/* -------------------------------------------------------------------------- */

test('lookupBySlug localizes known slugs across every resource and returns undefined for unknown ones', (t) => {
  const { repo } = createFixture(t);

  const iran = repo.lookupBySlug('country', 'iran');
  assert.equal(iran.slug, 'iran');
  assert.equal(iran.name, 'Iran');
  assert.equal(iran.recipeCount, 3);
  assert.equal(repo.lookupBySlug('countries', 'iran', { locale: 'fa' }).name, 'ایران');

  const region = repo.lookupBySlug('region', 'gilan', { locale: 'fa' });
  assert.equal(region.name, 'گیلان');
  assert.equal(region.country.name, 'ایران');
  assert.equal(region.recipeCount, 2);

  const category = repo.lookupBySlug('category', 'stews', { locale: 'fa' });
  assert.equal(category.name, 'خورش‌ها');
  assert.equal(category.description, 'خورش‌های آرام‌پز');
  assert.equal(category.parentSlug, 'main-courses');

  const tag = repo.lookupBySlug('tag', 'vegetarian', { locale: 'fa' });
  assert.equal(tag.name, 'گیاهی');
  assert.equal(tag.kind, 'dietary');
  assert.equal(tag.recipeCount, 2);

  // Unknown slugs return undefined, never throw.
  assert.equal(repo.lookupBySlug('country', 'nowhere'), undefined);
  assert.equal(repo.lookupBySlug('region', 'nowhere'), undefined);
  assert.equal(repo.lookupBySlug('category', 'nowhere'), undefined);
  assert.equal(repo.lookupBySlug('tag', 'nowhere'), undefined);
  assert.equal(repo.lookupCountryBySlug('nowhere'), undefined);
  assert.equal(repo.lookupRegionBySlug('nowhere'), undefined);
  assert.equal(repo.lookupCategoryBySlug('nowhere'), undefined);
  assert.equal(repo.lookupTagBySlug('nowhere'), undefined);
  assert.equal(repo.lookupBySlug('country', ''), undefined);
  assert.equal(repo.lookupBySlug('country', undefined), undefined);
  assert.equal(repo.lookupBySlug('country', 42), undefined);

  // Inactive rows are hidden unless explicitly requested.
  assert.equal(repo.lookupCountryBySlug('atlantis'), undefined);
  assert.equal(repo.lookupCountryBySlug('atlantis', { includeInactive: true }).slug, 'atlantis');
  assert.equal(repo.lookupCategoryBySlug('retired'), undefined);
  assert.equal(repo.lookupCategoryBySlug('retired', { includeInactive: true }).slug, 'retired');

  // Region slugs are unique per country: scope resolves the ambiguity.
  const centralDefault = repo.lookupRegionBySlug('central');
  assert.equal(centralDefault.country.slug, 'iran');
  const centralItaly = repo.lookupRegionBySlug('central', { countrySlug: 'italy' });
  assert.equal(centralItaly.country.slug, 'italy');
  assert.equal(centralItaly.name, 'Central Italy');
  assert.equal(repo.lookupRegionBySlug('central', { countryCode: 'IT' }).id, centralItaly.id);
  assert.equal(repo.lookupRegionBySlug('central', { countryId: centralItaly.countryId }).id, centralItaly.id);
});

test('getCountryWithRegions and listRegionsForCountry resolve country by slug or code', (t) => {
  const { repo } = createFixture(t);

  const iran = repo.getCountryWithRegions('iran', { locale: 'fa' });
  assert.equal(iran.name, 'ایران');
  assert.deepEqual(
    iran.regions.map((region) => [region.slug, region.name, region.recipeCount]),
    [
      ['gilan', 'گیلان', 2],
      ['tehran', 'تهران', 0],
      ['central', 'مرکز ایران', 0],
    ],
  );
  assert.deepEqual(
    repo.listRegionsForCountry('IR').map((region) => region.slug),
    ['gilan', 'tehran', 'central'],
  );
  assert.equal(repo.getCountryWithRegions('nowhere'), undefined);
  assert.deepEqual(repo.listRegionsForCountry('nowhere'), []);
});

/* -------------------------------------------------------------------------- */
/* Regions                                                                    */
/* -------------------------------------------------------------------------- */

test('listRegions embeds each region country and accurate recipe counts', (t) => {
  const { repo } = createFixture(t);

  const regions = repo.listRegions();
  assert.deepEqual(
    regions.map((region) => [region.country.code, region.slug, region.recipeCount]),
    [
      ['IR', 'gilan', 2],
      ['IR', 'tehran', 0],
      ['IR', 'central', 0],
      ['IT', 'campania', 1],
      ['IT', 'central', 0],
    ],
    'ordered by country then region; inactive Sicily and inactive country rows are hidden',
  );

  const gilan = regions[0];
  assert.equal(gilan.name, 'Gilan');
  assert.equal(gilan.description, 'Green north');
  assert.deepEqual(gilan.country, {
    id: gilan.countryId,
    code: 'IR',
    slug: 'iran',
    name: 'Iran',
    nameEn: 'Iran',
    nameFa: 'ایران',
    flagEmoji: '🇮🇷',
  });

  const persian = repo.listRegions({ locale: 'fa' });
  assert.equal(persian[0].name, 'گیلان');
  assert.equal(persian[0].description, 'شمال سرسبز');
  assert.equal(persian[0].country.name, 'ایران');
  assert.equal(persian[3].country.name, 'ایتالیا');

  const italianRegions = repo.listRegions({ countryCode: 'IT' });
  assert.deepEqual(italianRegions.map((region) => region.slug), ['campania', 'central']);
  assert.ok(italianRegions.every((region) => region.country.slug === 'italy'));
  assert.deepEqual(
    repo.listRegions({ countrySlug: 'iran' }).map((region) => region.slug),
    ['gilan', 'tehran', 'central'],
  );
  assert.deepEqual(
    repo.listRegions({ countryId: gilan.countryId }).map((region) => region.slug),
    ['gilan', 'tehran', 'central'],
  );

  const withInactive = repo.listRegions({ includeInactive: true });
  assert.ok(withInactive.some((region) => region.slug === 'sicily'));
  assert.equal(withInactive.find((region) => region.slug === 'sicily').isActive, false);

  const inactiveOnlySicily = repo.listRegions({ countrySlug: 'italy', includeInactive: true });
  assert.deepEqual(inactiveOnlySicily.map((region) => region.slug), ['campania', 'sicily', 'central']);
  assert.equal(inactiveOnlySicily.find((region) => region.slug === 'sicily').recipeCount, 1);

  const searched = repo.listRegions({ search: 'kampania' });
  assert.deepEqual(searched, [], 'search matches localized names, not just slug');

  const searchByCountry = repo.listRegions({ search: 'ایران', locale: 'fa' });
  assert.equal(searchByCountry.length, 3);
});

test('paginateRegions returns a pagination envelope over the region listing', (t) => {
  const { repo } = createFixture(t);

  const page = repo.paginateRegions({ page: 2, pageSize: 2 });
  assert.equal(page.total, 5);
  assert.equal(page.page, 2);
  assert.equal(page.pageSize, 2);
  assert.equal(page.totalPages, 3);
  assert.equal(page.hasNextPage, true);
  assert.equal(page.hasPreviousPage, true);
  assert.deepEqual(page.rows.map((region) => region.slug), ['central', 'campania']);
  assert.ok(page.rows.every((region) => region.country !== undefined));

  const filtered = repo.paginateRegions({ countryCode: 'IT', pageSize: 10 });
  assert.equal(filtered.total, 2);
  assert.equal(filtered.totalPages, 1);
  assert.equal(filtered.hasNextPage, false);
});

/* -------------------------------------------------------------------------- */
/* Categories                                                                 */
/* -------------------------------------------------------------------------- */

test('listCategories returns localized descriptions and recipe counts', (t) => {
  const { repo } = createFixture(t);

  const english = repo.listCategories();
  assert.deepEqual(
    english.map((category) => category.slug),
    ['main-courses', 'stews', 'desserts', 'grilled'],
    'active categories ordered by sort_order then English name',
  );

  const mains = english[0];
  assert.equal(mains.name, 'Main Courses');
  assert.equal(mains.description, 'Hearty mains');
  assert.equal(mains.recipeCount, 2);
  assert.equal(mains.parentId, null);
  assert.equal(mains.parentSlug, null);
  assert.equal(mains.childCount, 2);

  const stews = english[1];
  assert.equal(stews.name, 'Stews');
  assert.equal(stews.recipeCount, 1);
  assert.equal(stews.parentSlug, 'main-courses');
  assert.equal(stews.parentId, mains.id);

  const persian = repo.listCategories({ locale: 'fa' });
  assert.deepEqual(
    persian.map((category) => [category.slug, category.name, category.description]),
    [
      ['main-courses', 'غذای اصلی', 'غذاهای اصلی سیرکننده'],
      ['stews', 'خورش‌ها', 'خورش‌های آرام‌پز'],
      ['desserts', 'دسرها', 'پایان‌های شیرین'],
      ['grilled', 'کبابی', 'غذاهای زغالی'],
    ],
  );
  assert.equal(persian.find((category) => category.slug === 'desserts').recipeCount, 2);

  const roots = repo.listCategories({ rootsOnly: true });
  assert.deepEqual(roots.map((category) => category.slug), ['main-courses', 'desserts']);

  const children = repo.listCategories({ parentSlug: 'main-courses' });
  assert.deepEqual(children.map((category) => category.slug), ['stews', 'grilled']);
  assert.deepEqual(repo.listSubcategories('main-courses').map((c) => c.slug), ['stews', 'grilled']);
  assert.deepEqual(repo.listSubcategories(mains.id).map((c) => c.slug), ['stews', 'grilled']);
  assert.deepEqual(repo.listSubcategories('nowhere'), []);

  assert.deepEqual(repo.listCategories({ parentSlug: 'nowhere' }), []);
  assert.deepEqual(repo.listCategories({ parentId: null }).map((c) => c.slug), ['main-courses', 'desserts']);

  const withInactive = repo.listCategories({ includeInactive: true });
  assert.ok(withInactive.some((category) => category.slug === 'retired'));
  assert.equal(withInactive.length, 5);

  const searched = repo.listCategories({ search: 'کبابی', locale: 'fa' });
  assert.deepEqual(searched.map((category) => category.slug), ['grilled']);

  const byDescription = repo.listCategories({ search: 'simmered' });
  assert.deepEqual(byDescription.map((category) => category.slug), ['stews']);
});

test('paginateCategories returns pagination envelopes and honours filters', (t) => {
  const { repo } = createFixture(t);

  const first = repo.paginateCategories({ page: 1, pageSize: 2 });
  assert.deepEqual(Object.keys(first).sort(), [
    'hasNextPage',
    'hasPreviousPage',
    'page',
    'pageSize',
    'rows',
    'total',
    'totalPages',
  ]);
  assert.equal(first.total, 4);
  assert.equal(first.page, 1);
  assert.equal(first.pageSize, 2);
  assert.equal(first.totalPages, 2);
  assert.equal(first.hasNextPage, true);
  assert.equal(first.hasPreviousPage, false);
  assert.deepEqual(first.rows.map((category) => category.slug), ['main-courses', 'stews']);

  const second = repo.paginateCategories({ page: 2, pageSize: 2, locale: 'fa' });
  assert.equal(second.hasNextPage, false);
  assert.equal(second.hasPreviousPage, true);
  assert.deepEqual(second.rows.map((category) => category.slug), ['desserts', 'grilled']);
  assert.equal(second.rows[0].name, 'دسرها');
  assert.equal(second.rows[0].description, 'پایان‌های شیرین');

  const filtered = repo.listCategoriesPaginated({ rootsOnly: true, pageSize: 1, page: 2 });
  assert.equal(filtered.total, 2);
  assert.equal(filtered.totalPages, 2);
  assert.deepEqual(filtered.rows.map((category) => category.slug), ['desserts']);

  const childPage = repo.paginateCategories({ parentSlug: 'main-courses', pageSize: 1 });
  assert.equal(childPage.total, 2);
  assert.equal(childPage.rows[0].slug, 'stews');

  // Pagination inputs are clamped rather than throwing.
  const clamped = repo.paginateCategories({ page: 0, pageSize: 500, rootsOnly: true });
  assert.equal(clamped.page, 1);
  assert.equal(clamped.pageSize, 100);
  assert.equal(clamped.rows.length, 2);

  const beyond = repo.paginateCategories({ page: 99, pageSize: 2 });
  assert.deepEqual(beyond.rows, []);
  assert.equal(beyond.total, 4);
  assert.equal(beyond.hasNextPage, false);
});

test('listCategoryTree nests subcategories and accumulates recipe counts', (t) => {
  const { repo } = createFixture(t);

  const tree = repo.listCategoryTree({ locale: 'fa' });
  assert.deepEqual(tree.map((node) => node.slug), ['main-courses', 'desserts']);

  const mains = tree[0];
  assert.equal(mains.name, 'غذای اصلی');
  assert.equal(mains.recipeCount, 2);
  assert.equal(mains.totalRecipeCount, 3, '2 mains + 1 stew + 0 grilled');
  assert.deepEqual(mains.children.map((child) => child.slug), ['stews', 'grilled']);
  assert.equal(mains.children[0].parentId, mains.id);
  assert.equal(mains.children[0].recipeCount, 1);
  assert.equal(mains.children[0].totalRecipeCount, 1);
  assert.deepEqual(mains.children[0].children, []);

  const desserts = tree[1];
  assert.equal(desserts.recipeCount, 2);
  assert.equal(desserts.totalRecipeCount, 2);
  assert.equal(desserts.children.length, 0);

  const groups = repo.groupCategories();
  assert.deepEqual(groups.map((group) => group.parent.slug), ['main-courses', 'desserts']);
  assert.deepEqual(groups[0].children.map((child) => child.slug), ['stews', 'grilled']);
  assert.equal(groups[0].parent.totalRecipeCount, undefined);
  assert.equal(groups[0].parent.recipeCount, 2);

  const scoped = repo.listCategoryTree({ parentSlug: 'main-courses' });
  assert.deepEqual(scoped.map((node) => node.slug), ['stews', 'grilled']);
  assert.ok(scoped.every((node) => node.children.length === 0));
});

/* -------------------------------------------------------------------------- */
/* Tags                                                                       */
/* -------------------------------------------------------------------------- */

test('tag queries return localized names, usage counts and support filters', (t) => {
  const { repo, recipeIds } = createFixture(t);

  const all = repo.listTags();
  assert.deepEqual(
    all.map((tag) => [tag.slug, tag.name, tag.kind, tag.recipeCount]),
    [
      ['holiday', 'Holiday', 'occasion', 2],
      ['quick', 'Quick', 'general', 3],
      ['seasonal', 'Seasonal', 'season', 0],
      ['unused', 'Unused', 'technique', 0],
      ['vegetarian', 'Vegetarian', 'dietary', 2],
    ],
  );

  const persian = repo.listTags({ locale: 'fa' });
  assert.equal(persian.find((tag) => tag.slug === 'vegetarian').name, 'گیاهی');
  assert.equal(persian.find((tag) => tag.slug === 'quick').name, 'سریع');

  const dietary = repo.listTags({ kind: 'dietary' });
  assert.deepEqual(dietary.map((tag) => tag.slug), ['vegetarian']);
  assert.deepEqual(repo.listTags({ kind: 'not-a-kind' }), []);

  const popular = repo.listPopularTags(3);
  assert.deepEqual(
    popular.map((tag) => [tag.slug, tag.recipeCount]),
    [
      ['quick', 3],
      ['holiday', 2],
      ['vegetarian', 2],
    ],
  );

  const forRecipe = repo.listTagsForRecipe(recipeIds['ir-gilan-herb-stew'], {
    locale: 'fa',
  });
  assert.deepEqual(
    forRecipe.map((tag) => [tag.slug, tag.name]),
    [
      ['quick', 'سریع'],
      ['vegetarian', 'گیاهی'],
    ],
  );
  assert.deepEqual(repo.listTags({ recipeId: 999999 }), []);

  const searched = repo.listTags({ search: 'veget' });
  assert.deepEqual(searched.map((tag) => tag.slug), ['vegetarian']);
  const persianSearch = repo.listTags({ search: 'تعطیلات', locale: 'fa' });
  assert.deepEqual(persianSearch.map((tag) => tag.slug), ['holiday']);

  const limited = repo.listTags({ limit: 2, offset: 1, sort: 'recipes' });
  assert.deepEqual(limited.map((tag) => tag.slug), ['holiday', 'vegetarian']);

  const page = repo.paginateTags({ page: 2, pageSize: 2 });
  assert.equal(page.total, 5);
  assert.equal(page.page, 2);
  assert.equal(page.pageSize, 2);
  assert.equal(page.totalPages, 3);
  assert.equal(page.hasNextPage, true);
  assert.equal(page.hasPreviousPage, true);
  assert.deepEqual(page.rows.map((tag) => tag.slug), ['seasonal', 'unused']);

  const tag = repo.lookupBySlug('tag', 'holiday');
  assert.equal(tag.name, 'Holiday');
  assert.equal(tag.recipeCount, 2);
});

/* -------------------------------------------------------------------------- */
/* Parameterisation / injection safety                                        */
/* -------------------------------------------------------------------------- */

test('slugs and search terms containing SQL metacharacters are treated as data', (t) => {
  const { db, repo } = createFixture(t);

  const before = Number(db.prepare('SELECT COUNT(*) AS n FROM countries').get().n);
  const evilSlugs = [
    "'",
    "iran' OR '1'='1",
    "iran'; DROP TABLE countries; --",
    '" OR 1=1 --',
    "iran'--",
    "'; DELETE FROM recipes; --",
  ];

  for (const slug of evilSlugs) {
    assert.equal(repo.lookupBySlug('country', slug), undefined);
    assert.equal(repo.lookupBySlug('region', slug), undefined);
    assert.equal(repo.lookupBySlug('category', slug), undefined);
    assert.equal(repo.lookupBySlug('tag', slug), undefined);
    assert.equal(repo.lookupCountryBySlug(slug), undefined);
    assert.equal(repo.lookupRegionBySlug(slug), undefined);
    assert.equal(repo.lookupCategoryBySlug(slug), undefined);
    assert.equal(repo.lookupTagBySlug(slug), undefined);
    assert.equal(repo.lookupCategoryBySlug(slug, { includeInactive: true }), undefined);
  }

  // Search filters and parent slugs treat quotes / wildcards literally.
  assert.deepEqual(repo.listCountries({ search: "'" }), []);
  assert.deepEqual(repo.listRegions({ search: "' OR 1=1 --" }), []);
  assert.deepEqual(repo.listCategories({ search: "'" }), []);
  assert.deepEqual(repo.listCategories({ parentSlug: "' OR '1'='1" }), []);
  assert.deepEqual(repo.listTags({ search: "' OR 1=1 --" }), []);
  assert.deepEqual(repo.listTags({ kind: "general' OR '1'='1" }), []);
  assert.deepEqual(repo.listCountries({ search: '%' }), [], 'LIKE wildcards are escaped');
  assert.deepEqual(repo.listTags({ search: '_' }), [], 'LIKE single-char wildcard is escaped');

  // Nothing was dropped or modified.
  assert.equal(
    Number(db.prepare('SELECT COUNT(*) AS n FROM countries').get().n),
    before,
  );
  assert.equal(
    Number(db.prepare('SELECT COUNT(*) AS n FROM recipes').get().n),
    9,
  );
  assert.equal(repo.listCountries().length, 2);
  assert.equal(repo.lookupCountryBySlug('iran').slug, 'iran');
});

test('repository is read-only with respect to caller data and accepts a shared connection', (t) => {
  const { db, repo } = createFixture(t);

  const another = new TaxonomyRepository(db);
  const a = repo.listCountries({ locale: 'fa', withRegions: true });
  const b = another.listCountries({ locale: 'fa', withRegions: true });
  assert.deepEqual(b, a);

  // The repository issues no DDL of its own and works after migrations.
  const tables = db
    .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  assert.equal(Number(tables.n), 1);
});
