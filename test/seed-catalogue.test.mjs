import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runSeed } from '../scripts/seed.ts';

const CATALOGUE_TABLES = [
  'countries',
  'regions',
  'categories',
  'recipes',
  'ingredients',
  'steps',
];

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-catalogue-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const report = runSeed({ dbPath });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => db.close());
  return { db, report, dbPath };
}

function rows(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}

function count(db, sql, ...params) {
  return Number(db.prepare(sql).get(...params).n);
}

test('seed populates at least 6 countries spanning 2+ regions and at least 8 categories', (t) => {
  const { db } = seededDatabase(t);

  const countryCount = count(db, 'SELECT COUNT(*) AS n FROM countries');
  assert.ok(countryCount >= 6, `expected at least 6 countries, got ${countryCount}`);

  const countriesWithRegions = count(
    db,
    'SELECT COUNT(DISTINCT country_id) AS n FROM regions',
  );
  assert.ok(
    countriesWithRegions >= 2,
    `expected regions in at least 2 distinct countries, got ${countriesWithRegions}`,
  );

  const distinctRegionCountries = count(
    db,
    `SELECT COUNT(*) AS n FROM (
       SELECT DISTINCT c.code
       FROM countries c JOIN regions r ON r.country_id = c.id
     )`,
  );
  assert.ok(distinctRegionCountries >= 2);

  const regionCount = count(db, 'SELECT COUNT(*) AS n FROM regions');
  assert.ok(regionCount >= countriesWithRegions, 'each covered country needs at least one region');

  const categoryCount = count(db, 'SELECT COUNT(*) AS n FROM categories');
  assert.ok(categoryCount >= 8, `expected at least 8 categories, got ${categoryCount}`);

  // Every country and category is bilingual.
  const untranslatedCountries = count(
    db,
    `SELECT COUNT(*) AS n FROM countries
     WHERE name_en IS NULL OR trim(name_en) = '' OR name_fa IS NULL OR trim(name_fa) = ''`,
  );
  assert.equal(untranslatedCountries, 0, 'every country needs en and fa names');

  const untranslatedCategories = count(
    db,
    `SELECT COUNT(*) AS n FROM categories
     WHERE name_en IS NULL OR trim(name_en) = '' OR name_fa IS NULL OR trim(name_fa) = ''`,
  );
  assert.equal(untranslatedCategories, 0, 'every category needs en and fa names');

  const tagCount = count(db, 'SELECT COUNT(*) AS n FROM tags');
  assert.ok(tagCount >= 5, `expected a seeded tag set, got ${tagCount}`);

  // Categories and countries are actually used by the catalogue.
  const usedCategories = count(
    db,
    'SELECT COUNT(DISTINCT category_id) AS n FROM recipes WHERE status = ?',
    'published',
  );
  assert.ok(usedCategories >= 8, 'published recipes should cover at least 8 categories');
});

test('seed populates at least 20 recipes, each with English and Persian name and description', (t) => {
  const { db } = seededDatabase(t);

  const recipeCount = count(db, 'SELECT COUNT(*) AS n FROM recipes');
  assert.ok(recipeCount >= 20, `expected at least 20 recipes, got ${recipeCount}`);

  // Columns on the recipe row itself.
  const incompleteRecipes = rows(
    db,
    `SELECT slug FROM recipes
     WHERE name_en IS NULL OR trim(name_en) = ''
        OR name_fa IS NULL OR trim(name_fa) = ''
        OR description_en IS NULL OR trim(description_en) = ''
        OR description_fa IS NULL OR trim(description_fa) = ''
        OR cultural_background_en IS NULL OR trim(cultural_background_en) = ''
        OR cultural_background_fa IS NULL OR trim(cultural_background_fa) = ''
        OR prep_minutes < 0 OR cook_minutes < 0 OR total_minutes <= 0
        OR servings <= 0
        OR difficulty NOT IN ('easy', 'medium', 'hard')`,
  );
  assert.deepEqual(incompleteRecipes, [], 'every recipe needs bilingual content and valid metadata');

  // Translation records for both locales with a real name and description.
  const recipesMissingTranslations = rows(
    db,
    `SELECT r.slug,
            SUM(CASE WHEN t.locale = 'en' AND trim(t.name) <> '' AND trim(t.description) <> '' THEN 1 ELSE 0 END) AS en_count,
            SUM(CASE WHEN t.locale = 'fa' AND trim(t.name) <> '' AND trim(t.description) <> '' THEN 1 ELSE 0 END) AS fa_count
     FROM recipes r
     LEFT JOIN recipe_translations t ON t.recipe_id = r.id
     GROUP BY r.id
     HAVING en_count < 1 OR fa_count < 1`,
  );
  assert.deepEqual(
    recipesMissingTranslations,
    [],
    'every recipe must have en and fa translation rows with name and description',
  );

  // Nutrition, dietary flags and allergens are present on every recipe.
  for (const row of rows(db, 'SELECT slug, nutrition, dietary_flags, allergens FROM recipes')) {
    const nutrition = JSON.parse(row.nutrition);
    for (const key of ['calories', 'protein_g', 'carbs_g', 'fat_g']) {
      assert.equal(typeof nutrition[key], 'number', `${row.slug} nutrition.${key}`);
    }
    assert.ok(Array.isArray(JSON.parse(row.dietary_flags)), `${row.slug} dietary_flags`);
    assert.ok(Array.isArray(JSON.parse(row.allergens)), `${row.slug} allergens`);
  }
});

test('every seeded recipe has at least 2 quantified ingredients with a density and 2 sequential steps', (t) => {
  const { db } = seededDatabase(t);

  const recipeIds = rows(db, 'SELECT id, slug FROM recipes ORDER BY id');
  assert.ok(recipeIds.length >= 20);

  for (const { id, slug } of recipeIds) {
    const ingredients = rows(
      db,
      `SELECT position, quantity, unit, density_g_per_ml
       FROM ingredients WHERE recipe_id = ? ORDER BY position`,
      id,
    );
    const quantified = ingredients.filter(
      (item) =>
        typeof item.quantity === 'number' &&
        item.quantity > 0 &&
        typeof item.unit === 'string' &&
        item.unit.trim().length > 0 &&
        typeof item.density_g_per_ml === 'number' &&
        item.density_g_per_ml > 0,
    );
    assert.ok(
      quantified.length >= 2,
      `${slug} needs at least 2 ingredients with quantity, unit and density (has ${quantified.length})`,
    );
    assert.deepEqual(
      ingredients.map((item) => Number(item.position)),
      ingredients.map((_, index) => index + 1),
      `${slug} ingredient positions must be sequential from 1`,
    );

    const steps = rows(
      db,
      `SELECT position, instruction_en, instruction_fa, duration_minutes, tip_en, tip_fa, safety_note_en, safety_note_fa
       FROM steps WHERE recipe_id = ? ORDER BY position`,
      id,
    );
    assert.ok(steps.length >= 2, `${slug} needs at least 2 steps`);
    assert.deepEqual(
      steps.map((item) => Number(item.position)),
      steps.map((_, index) => index + 1),
      `${slug} step positions must be sequential from 1`,
    );
    for (const step of steps) {
      assert.ok(String(step.instruction_en).trim().length > 0, `${slug} step needs English text`);
      assert.ok(String(step.instruction_fa).trim().length > 0, `${slug} step needs Persian text`);
      assert.equal(typeof step.duration_minutes, 'number', `${slug} step needs a duration`);
      assert.ok(step.duration_minutes >= 0);
    }

    // Tips and safety notes are carried in both languages wherever present.
    const hasTip = steps.some((step) => step.tip_en && step.tip_fa);
    const hasSafety = steps.some((step) => step.safety_note_en && step.safety_note_fa);
    assert.equal(hasTip, true, `${slug} should carry at least one bilingual tip`);
    assert.equal(hasSafety, true, `${slug} should carry at least one bilingual safety note`);
  }
});

test('seeded ingredient densities cover rice, flour, water, oil and milk for conversion tests', (t) => {
  const { db } = seededDatabase(t);

  const expected = ['rice', 'flour', 'water', 'oil', 'milk'];
  for (const keyword of expected) {
    const matches = rows(
      db,
      `SELECT name_en, density_g_per_ml FROM ingredients
       WHERE lower(name_en) LIKE ? AND density_g_per_ml IS NOT NULL AND density_g_per_ml > 0`,
      `%${keyword}%`,
    );
    assert.ok(matches.length > 0, `expected a seeded ingredient with a density for ${keyword}`);
  }

  // Densities differ between ingredients rather than using one flat factor.
  const positive = rows(
    db,
    `SELECT name_en, density_g_per_ml FROM ingredients
     WHERE density_g_per_ml IS NOT NULL AND density_g_per_ml > 0`,
  );
  const distinct = new Set(positive.map((row) => Number(row.density_g_per_ml)));
  assert.ok(distinct.size >= 3, 'densities should vary between ingredients');

  const densityFor = (keyword) =>
    Number(
      db
        .prepare(
          `SELECT density_g_per_ml FROM ingredients
           WHERE lower(name_en) LIKE ? AND density_g_per_ml IS NOT NULL
           ORDER BY id LIMIT 1`,
        )
        .get(`%${keyword}%`).density_g_per_ml,
    );

  assert.ok(densityFor('water') > 0.9 && densityFor('water') <= 1.1, 'water density ~1 g/ml');
  assert.ok(densityFor('oil') > 0.8 && densityFor('oil') < densityFor('water'), 'oil is lighter than water');
  assert.ok(densityFor('flour') > 0 && densityFor('flour') < densityFor('water'), 'flour is lighter than water');
  assert.ok(densityFor('rice') > 0 && densityFor('rice') < densityFor('oil'), 'rice density is below oil');
  assert.ok(densityFor('milk') > densityFor('water'), 'milk is denser than water');
});

test('seeding twice leaves identical row counts for the catalogue tables', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-catalogue-reseed-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  runSeed({ dbPath });

  const readCounts = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return Object.fromEntries(
        CATALOGUE_TABLES.map((table) => [
          table,
          Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n),
        ]),
      );
    } finally {
      db.close();
    }
  };

  const first = readCounts();
  for (const table of CATALOGUE_TABLES) {
    assert.ok(first[table] > 0, `${table} should have rows after the first seed`);
  }
  assert.ok(first.countries >= 6);
  assert.ok(first.categories >= 8);
  assert.ok(first.recipes >= 20);

  const second = runSeed({ dbPath });
  assert.equal(second.totals.inserted, 0, 'second seed must not insert rows');
  assert.equal(second.totals.updated, 0, 'second seed must not update rows');

  const third = runSeed({ dbPath });
  assert.equal(third.totals.inserted, 0);
  assert.equal(third.totals.updated, 0);

  const after = readCounts();
  assert.deepEqual(after, first, 'row counts must be identical after seeding twice');
});
