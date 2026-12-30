/**
 * Tests for the public recipe detail page (`/[locale]/recipes/[slug]`):
 *  - page data loader (`src/server/domain/recipes/detail-page.ts`) over the
 *    project's own seeded bilingual catalogue,
 *  - recipe detail repository aggregate completeness,
 *  - not-found signals for unknown / unpublished / deleted slugs,
 *  - pure server-side rendered output (allergen block, dual rating
 *    dimensions with average and count, nutrition, steps, tags, attribution,
 *    last-reviewed date, RTL root),
 *  - source-level guarantees: the page imports no SQL and calls only the
 *    view-model/repository service layer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runSeed } from '../scripts/seed.ts';
import {
  MAX_RECIPE_DETAIL_SERVINGS,
  isRecipeNotFound,
  loadRecipeDetailPage,
  parseServingsQuery,
  parseUnitSystemQuery,
} from '../src/server/domain/recipes/detail-page.ts';
import {
  RECIPE_DETAIL_DICTIONARY,
  RECIPE_DETAIL_MESSAGE_KEYS,
  getRecipeDetailStrings,
} from '../src/server/domain/recipes/detail-strings.ts';
import { renderRecipeDetailView } from '../src/server/domain/recipes/detail-render.ts';
import { RecipeDetailRepository } from '../src/server/repositories/recipe-detail.repository.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-recipe-detail-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  runSeed({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  return { db, dbPath };
}

const RICE = 'persian-saffron-rice';
const STEW = 'ghormeh-sabzi';

const PAGE_FILE = new URL(
  '../src/app/[locale]/recipes/[slug]/page.tsx',
  import.meta.url,
);
const SERVICE_FILE = new URL(
  '../src/server/domain/recipes/detail-page.ts',
  import.meta.url,
);
const REPOSITORY_FILE = new URL(
  '../src/server/repositories/recipe-detail.repository.ts',
  import.meta.url,
);

const SQL_PATTERNS = [
  /\bSELECT\b/,
  /\bINSERT\s+INTO\b/i,
  /\bUPDATE\s+\w+\s+SET\b/i,
  /\bDELETE\s+FROM\b/i,
  /\.prepare\s*\(/,
  /\.exec\s*\(/,
  /new\s+DatabaseSync/,
  /node:sqlite/,
  /PRAGMA\s+/,
];

function read(url) {
  return readFileSync(url, 'utf8');
}

/* -------------------------------------------------------------------------- */
/* Dictionary                                                                 */
/* -------------------------------------------------------------------------- */

test('recipe detail dictionary defines every key in English and Persian', () => {
  for (const key of RECIPE_DETAIL_MESSAGE_KEYS) {
    const en = RECIPE_DETAIL_DICTIONARY.en[key];
    const fa = RECIPE_DETAIL_DICTIONARY.fa[key];
    assert.equal(typeof en, 'string', `en ${key}`);
    assert.equal(typeof fa, 'string', `fa ${key}`);
    assert.ok(en.trim() !== '', `en ${key} must not be empty`);
    assert.ok(/[\u0600-\u06FF]/.test(fa), `fa ${key} must be Persian`);
    assert.notEqual(en, fa, `fa ${key} must be translated`);
  }
  assert.equal(getRecipeDetailStrings('fa')['section.allergens'], 'اطلاعات آلرژن‌ها');
  assert.equal(getRecipeDetailStrings('en')['section.allergens'], 'Allergen information');
  assert.equal(getRecipeDetailStrings('de-DE')['section.steps'], 'Method');
});

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

test('recipe detail repository loads the complete published aggregate', (t) => {
  const { db } = seededDatabase(t);
  const repo = new RecipeDetailRepository(db);

  const aggregate = repo.findPublishedBySlug(RICE);
  assert.ok(aggregate, 'seeded recipe must be found');
  assert.equal(aggregate.recipe.slug, RICE);
  assert.equal(aggregate.recipe.name_en, 'Persian Saffron Rice');
  assert.equal(aggregate.recipe.name_fa, 'برنج زعفرانی');
  assert.equal(aggregate.recipe.country_slug, 'iran');
  assert.equal(aggregate.recipe.region_slug, 'tehran');
  assert.equal(aggregate.recipe.category_slug, 'sides');

  assert.equal(aggregate.ingredients.length, 6);
  assert.equal(aggregate.ingredients[0].name_en, 'basmati rice');
  assert.equal(aggregate.ingredients[0].density_g_per_ml, 0.78);
  const butter = aggregate.ingredients.find((row) => row.name_en === 'butter');
  assert.ok(butter);
  assert.deepEqual(JSON.parse(butter.allergens), ['milk']);

  assert.equal(aggregate.steps.length, 4);
  assert.deepEqual(
    aggregate.steps.map((step) => step.position),
    [1, 2, 3, 4],
  );
  const steamStep = aggregate.steps.find((step) => step.position === 2);
  assert.ok(steamStep.safety_note_en.includes('Steam'));
  assert.equal(steamStep.duration_minutes, 7);

  assert.deepEqual(
    aggregate.tags.map((tag) => tag.slug),
    ['gluten-free', 'holiday', 'traditional', 'vegetarian'],
  );

  assert.equal(aggregate.translations.length, 2);
  assert.ok(aggregate.translations.every((row) => row.status === 'approved'));
  assert.deepEqual(Object.keys(aggregate.foodDistribution).sort(), ['1', '2', '3', '4', '5']);
  assert.equal(aggregate.foodDistribution[5], 0);

  // Draft/unpublished-only translation rows never leave the repository.
  db.prepare(
    "UPDATE recipe_translations SET status = 'draft' WHERE recipe_id = ?",
  ).run(aggregate.recipe.id);
  const withoutApproved = repo.findPublishedBySlug(RICE);
  assert.equal(withoutApproved.translations.length, 0);
});

test('recipe detail repository rejects unknown, blank and unpublished slugs', (t) => {
  const { db } = seededDatabase(t);
  const repo = new RecipeDetailRepository(db);

  for (const slug of ['does-not-exist', '', '   ', 'Persian-Saffron-Rice', null, 42]) {
    assert.equal(repo.findPublishedBySlug(slug), null, `slug ${JSON.stringify(slug)}`);
  }

  db.prepare("UPDATE recipes SET status = 'draft' WHERE slug = ?").run(STEW);
  assert.equal(repo.findPublishedBySlug(STEW), null);

  db.prepare(
    "UPDATE recipes SET status = 'published', deleted_at = ? WHERE slug = ?",
  ).run('2026-05-01T00:00:00.000Z', STEW);
  assert.equal(repo.findPublishedBySlug(STEW), null);
});

/* -------------------------------------------------------------------------- */
/* Loader: complete view-model in en and fa                                   */
/* -------------------------------------------------------------------------- */

test('page data loader produces the complete view-model for a seeded slug in English', (t) => {
  const { db } = seededDatabase(t);
  const data = loadRecipeDetailPage(db, RICE, { locale: 'en' });

  assert.equal(data.status, 'ok');
  assert.equal(data.kind, 'recipe');
  assert.equal(data.locale, 'en');
  assert.equal(data.direction, 'ltr');
  assert.equal(isRecipeNotFound(data), false);

  const vm = data.viewModel;
  assert.equal(vm.id > 0, true);
  assert.equal(vm.slug, RICE);
  assert.equal(vm.locale, 'en');
  assert.equal(vm.direction, 'ltr');
  assert.equal(vm.name, 'Persian Saffron Rice');
  assert.deepEqual(vm.localizedNames, {
    en: 'Persian Saffron Rice',
    fa: 'برنج زعفرانی',
  });

  // Origin and category.
  assert.equal(vm.origin.country.slug, 'iran');
  assert.equal(vm.origin.country.code, 'IR');
  assert.equal(vm.origin.country.name, 'Iran');
  assert.equal(vm.origin.region.slug, 'tehran');
  assert.equal(vm.category.slug, 'sides');
  assert.equal(vm.category.name, 'Side Dishes');

  // Description, cultural background, times, difficulty, servings.
  assert.match(vm.description, /basmati rice steamed with butter and saffron/i);
  assert.match(vm.culturalBackground, /Persian hospitality/);
  assert.equal(vm.times.prepMinutes, 20);
  assert.equal(vm.times.cookMinutes, 40);
  assert.equal(vm.times.totalMinutes, 60);
  assert.equal(vm.times.totalLabel, '60 min');
  assert.equal(vm.difficulty.code, 'easy');
  assert.equal(vm.difficulty.label, 'Easy');
  assert.equal(vm.baseServings, 4);
  assert.equal(vm.servings, 4);
  assert.equal(vm.servingsLabel, 'Serves 4');

  // Per-serving nutrition and dietary flags / allergens.
  assert.equal(vm.nutrition.basis, 'per_serving');
  assert.equal(vm.nutrition.perServing.calories, 340);
  assert.equal(vm.nutrition.perServing.protein_g, 6);
  assert.equal(vm.nutrition.total.calories, 1360);
  assert.equal(vm.nutrition.accuracy, 'estimated');
  assert.ok(vm.nutrition.items.some((item) => item.code === 'calories' && item.unit === 'kcal'));
  assert.deepEqual(
    vm.dietaryFlags.map((flag) => flag.code),
    ['vegetarian', 'gluten-free'],
  );
  assert.equal(vm.dietaryFlags[0].label, 'Vegetarian');
  assert.deepEqual(vm.allergens.map((allergen) => allergen.code), ['milk']);
  assert.equal(vm.allergens[0].label, 'Milk');

  // Tags, source attribution, last-reviewed date.
  assert.deepEqual(vm.tags.map((tag) => tag.slug), [
    'gluten-free',
    'holiday',
    'traditional',
    'vegetarian',
  ]);
  assert.ok(vm.tags.every((tag) => tag.name.trim() !== ''));
  assert.match(vm.sourceAttribution, /Cookella editorial team/);
  assert.equal(vm.source.attribution, vm.sourceAttribution);
  assert.equal(vm.source.label, 'Source');
  assert.equal(typeof vm.lastReviewedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(vm.lastReviewedAt)));
  assert.ok(vm.lastReviewedAtFormatted.trim() !== '');
  assert.equal(vm.lastReviewedAtLabel, 'Last reviewed');

  // Dual rating dimensions: average, count and distribution.
  assert.equal(vm.foodRating.dimension, 'food');
  assert.equal(vm.foodRating.label, 'Food rating');
  assert.equal(vm.foodRating.average, 4.7);
  assert.equal(vm.foodRating.count, 26);
  assert.equal(vm.foodRating.hasRatings, true);
  assert.equal(vm.tutorialRating.dimension, 'tutorial');
  assert.equal(vm.tutorialRating.label, 'Tutorial rating');
  assert.equal(vm.tutorialRating.average, 4.6);
  assert.equal(vm.tutorialRating.count, 18);
  assert.equal(vm.tutorialRating.hasRatings, true);

  // Scaled ingredient list state with density-aware lines.
  assert.equal(data.ingredients.baseServings, 4);
  assert.equal(data.ingredients.servings, 4);
  assert.equal(data.ingredients.lines.length, 6);
  assert.equal(data.ingredients.lines[0].name, 'basmati rice');
  assert.equal(data.ingredients.lines[0].quantity, 300);
  assert.equal(data.ingredients.lines[0].unit, 'g');
  assert.equal(
    data.ingredients.ingredients.find((item) => item.name === 'basmati rice').density,
    0.78,
  );

  // Ordered steps with durations, tips and safety notes.
  assert.equal(data.steps.length, 4);
  assert.deepEqual(data.steps.map((step) => step.position), [1, 2, 3, 4]);
  assert.equal(data.steps[0].durationMinutes, 20);
  assert.equal(data.steps[0].durationLabel, '20 min');
  assert.match(data.steps[0].tip, /shortens the cooking time/);
  assert.equal(data.steps[0].safetyNote, null);
  assert.match(data.steps[1].safetyNote, /Steam from a boiling pot/);
  assert.match(data.steps[1].instruction, /Bring 900 ml water/);
});

test('page data loader localizes the complete view-model in Persian with RTL', (t) => {
  const { db } = seededDatabase(t);
  const data = loadRecipeDetailPage(db, RICE, { locale: 'fa' });

  assert.equal(data.status, 'ok');
  assert.equal(data.locale, 'fa');
  assert.equal(data.direction, 'rtl');

  const vm = data.viewModel;
  assert.equal(vm.locale, 'fa');
  assert.equal(vm.direction, 'rtl');
  assert.equal(vm.name, 'برنج زعفرانی');
  assert.match(vm.description, /برنج بسماتی/);
  assert.match(vm.culturalBackground, /مهمان‌نوازی ایرانی/);
  assert.equal(vm.origin.country.name, 'ایران');
  assert.equal(vm.origin.region.name, 'تهران');
  assert.equal(vm.category.name, 'مخلفات');
  assert.equal(vm.difficulty.label, 'آسان');
  assert.equal(vm.times.totalLabel, '60 دقیقه');
  assert.equal(vm.servingsLabel, 'برای 4 نفر');
  assert.equal(vm.allergens[0].label, 'شیر');
  assert.equal(vm.dietaryFlags[0].label, 'گیاهی');
  assert.equal(vm.foodRating.label, 'امتیاز غذا');
  assert.equal(vm.tutorialRating.label, 'امتیاز آموزش');
  assert.equal(vm.source.label, 'منبع');
  assert.equal(vm.lastReviewedAtLabel, 'آخرین بازبینی');
  assert.ok(vm.lastReviewedAtFormatted.trim() !== '');
  assert.ok(vm.tags.some((tag) => /[\u0600-\u06FF]/.test(tag.name)));

  // Every step is translated, preserving order and durations.
  assert.equal(data.steps.length, 4);
  assert.ok(data.steps.every((step) => /[\u0600-\u06FF]/.test(step.instruction)));
  assert.equal(data.steps[0].durationLabel, '20 دقیقه');

  assert.equal(data.ingredients.locale, 'fa');
  assert.equal(data.ingredients.direction, 'rtl');
  assert.equal(data.ingredients.lines[0].name, 'برنج بسماتی');
  assert.match(data.ingredients.lines[0].unitLabel, /[\u0600-\u06FF]/);
  assert.equal(data.strings['section.steps'], 'روش تهیه');
});

test('page data loader falls back to English for unknown locale input', (t) => {
  const { db } = seededDatabase(t);
  const data = loadRecipeDetailPage(db, RICE, { locale: 'de-DE' });
  assert.equal(data.status, 'ok');
  assert.equal(data.locale, 'en');
  assert.equal(data.direction, 'ltr');
  assert.equal(data.viewModel.name, 'Persian Saffron Rice');
  assert.equal(data.strings['section.steps'], 'Method');
});

/* -------------------------------------------------------------------------- */
/* Loader: scaling and units                                                  */
/* -------------------------------------------------------------------------- */

test('servings query scales ingredients and nutrition totals', (t) => {
  const { db } = seededDatabase(t);
  const doubled = loadRecipeDetailPage(db, RICE, { locale: 'en', servings: 8 });
  assert.equal(doubled.status, 'ok');
  assert.equal(doubled.viewModel.servings, 8);
  assert.equal(doubled.viewModel.scale, 2);
  assert.equal(doubled.viewModel.servingsLabel, 'Serves 8');
  assert.equal(doubled.ingredients.servings, 8);

  const rice = doubled.ingredients.lines.find((line) => line.name === 'basmati rice');
  assert.equal(rice.scaledQuantity, 600);
  const butter = doubled.ingredients.lines.find((line) => line.name === 'butter');
  assert.equal(butter.scaledQuantity, 80);

  // Per-serving values stay constant; totals scale linearly.
  assert.equal(doubled.viewModel.nutrition.perServing.calories, 340);
  assert.equal(doubled.viewModel.nutrition.total.calories, 2720);

  // Invalid servings fall back to the recipe base servings.
  const invalid = loadRecipeDetailPage(db, RICE, { locale: 'en', servings: 0 });
  assert.equal(invalid.status, 'ok');
  assert.equal(invalid.viewModel.servings, 4);
  assert.equal(invalid.ingredients.servings, 4);
});

test('unit-system option converts mass/volume lines using per-ingredient density', (t) => {
  const { db } = seededDatabase(t);
  const imperial = loadRecipeDetailPage(db, RICE, {
    locale: 'en',
    unitSystem: 'imperial',
  });
  assert.equal(imperial.status, 'ok');
  assert.equal(imperial.ingredients.unitSystem, 'imperial');

  const rice = imperial.ingredients.lines.find((line) => line.name === 'basmati rice');
  assert.equal(rice.convertible, true);
  assert.notEqual(rice.unit, 'g');
  assert.notEqual(rice.displayQuantity, '');

  const metric = loadRecipeDetailPage(db, RICE, {
    locale: 'en',
    unitSystem: 'metric',
  });
  assert.equal(metric.ingredients.unitSystem, 'metric');
  assert.equal(metric.ingredients.lines.find((line) => line.name === 'basmati rice').unit, 'g');
});

test('query parsers accept only well-formed serving and unit values', () => {
  assert.equal(parseServingsQuery('6'), 6);
  assert.equal(parseServingsQuery(['8', '2']), 8);
  assert.equal(parseServingsQuery(` ${MAX_RECIPE_DETAIL_SERVINGS + 50} `), MAX_RECIPE_DETAIL_SERVINGS);
  for (const bad of [undefined, '', '0', '-2', 'abc', '1.5', '1e2', null, 6]) {
    assert.equal(parseServingsQuery(bad), undefined, `servings ${JSON.stringify(bad)}`);
  }
  assert.equal(parseUnitSystemQuery('imperial'), 'imperial');
  assert.equal(parseUnitSystemQuery([' METRIC ']), 'metric');
  for (const bad of [undefined, '', 'us', 'grams', null, 1]) {
    assert.equal(parseUnitSystemQuery(bad), undefined, `units ${JSON.stringify(bad)}`);
  }
});

/* -------------------------------------------------------------------------- */
/* Loader: not-found signal                                                   */
/* -------------------------------------------------------------------------- */

test('unknown, unpublished, deleted and malformed slugs yield a notFound signal', (t) => {
  const { db } = seededDatabase(t);

  for (const slug of ['no-such-recipe', '', '   ', 'Persian-Saffron-Rice', 'ghormeh-sabzi/extra']) {
    const result = loadRecipeDetailPage(db, slug, { locale: 'en' });
    assert.equal(result.status, 'not-found', `slug ${JSON.stringify(slug)}`);
    assert.equal(isRecipeNotFound(result), true);
    assert.equal(result.resource, 'recipe');
    assert.equal('viewModel' in result, false);
    assert.equal('ingredients' in result, false);
    assert.equal('steps' in result, false);

    const fa = loadRecipeDetailPage(db, slug, { locale: 'fa' });
    assert.equal(fa.status, 'not-found');
    assert.equal(isRecipeNotFound(fa), true);
  }

  db.prepare("UPDATE recipes SET status = 'draft' WHERE slug = ?").run(STEW);
  assert.equal(loadRecipeDetailPage(db, STEW, { locale: 'en' }).status, 'not-found');

  db.prepare(
    "UPDATE recipes SET status = 'published', deleted_at = ? WHERE slug = ?",
  ).run('2026-05-01T00:00:00.000Z', STEW);
  assert.equal(loadRecipeDetailPage(db, STEW, { locale: 'en' }).status, 'not-found');
});

/* -------------------------------------------------------------------------- */
/* Rendered output                                                            */
/* -------------------------------------------------------------------------- */

test('allergen warning block is present when allergens exist and absent otherwise', (t) => {
  const { db } = seededDatabase(t);

  // persian-saffron-rice declares milk (and butter carries a milk allergen).
  const withAllergens = loadRecipeDetailPage(db, RICE, { locale: 'en' });
  assert.equal(withAllergens.viewModel.allergens.length, 1);
  const htmlWith = renderRecipeDetailView(withAllergens);
  assert.ok(htmlWith.includes('data-allergen-warning="true"'));
  assert.ok(htmlWith.includes('Allergen warning'));
  assert.ok(htmlWith.includes('data-allergen-code="milk"'));
  assert.ok(htmlWith.includes('>Milk</li>'));
  assert.ok(htmlWith.includes('This recipe contains the following allergens:'));
  assert.ok(htmlWith.includes('Always check ingredient labels'));

  // ghormeh-sabzi has no allergens at all.
  const withoutAllergens = loadRecipeDetailPage(db, STEW, { locale: 'en' });
  assert.equal(withoutAllergens.viewModel.allergens.length, 0);
  const htmlWithout = renderRecipeDetailView(withoutAllergens);
  assert.equal(htmlWithout.includes('data-allergen-warning'), false);
  assert.equal(htmlWithout.includes('Allergen warning'), false);
  assert.equal(htmlWithout.includes('data-allergen-code'), false);

  // Localized Persian warning block.
  const fa = loadRecipeDetailPage(db, RICE, { locale: 'fa' });
  const htmlFa = renderRecipeDetailView(fa);
  assert.ok(htmlFa.includes('data-allergen-warning="true"'));
  assert.ok(htmlFa.includes('هشدار آلرژن'));
  assert.ok(htmlFa.includes('data-allergen-code="milk"'));
  assert.ok(htmlFa.includes('>شیر</li>'));
  assert.equal(renderRecipeDetailView(loadRecipeDetailPage(db, STEW, { locale: 'fa' })).includes('data-allergen-warning'), false);

  // Adding an allergen to the recipe row makes the block appear; the
  // ingredient-derived union also counts as "allergens exist".
  db.prepare(
    "UPDATE recipes SET allergens = ? WHERE slug = ?",
  ).run(JSON.stringify(['sesame', 'nuts']), STEW);
  const added = loadRecipeDetailPage(db, STEW, { locale: 'en' });
  assert.deepEqual(added.viewModel.allergens.map((a) => a.code), ['sesame', 'nuts']);
  const htmlAdded = renderRecipeDetailView(added);
  assert.ok(htmlAdded.includes('data-allergen-warning="true"'));
  assert.ok(htmlAdded.includes('data-allergen-code="sesame"'));
  assert.ok(htmlAdded.includes('data-allergen-code="nuts"'));
});

test('rendered output displays both rating dimensions with average and count', (t) => {
  const { db } = seededDatabase(t);
  const data = loadRecipeDetailPage(db, RICE, { locale: 'en' });
  const html = renderRecipeDetailView(data);

  // Both dimensions exist as independent blocks.
  assert.ok(html.includes('data-rating-dimension="food"'));
  assert.ok(html.includes('data-rating-dimension="tutorial"'));

  // Food: average 4.7 from 26 ratings.
  assert.ok(html.includes('data-rating-average="4.7"'));
  assert.ok(html.includes('data-rating-count="26"'));
  assert.ok(html.includes('data-rating-average-value="4.7"'));
  assert.ok(html.includes('data-rating-count-value="26"'));
  assert.ok(html.includes('>4.7</span>'));
  assert.ok(html.includes('26 ratings'));
  assert.ok(html.includes('Food rating'));

  // Tutorial: average 4.6 from 18 ratings.
  assert.ok(html.includes('data-rating-average="4.6"'));
  assert.ok(html.includes('data-rating-count="18"'));
  assert.ok(html.includes('data-rating-average-value="4.6"'));
  assert.ok(html.includes('data-rating-count-value="18"'));
  assert.ok(html.includes('>4.6</span>'));
  assert.ok(html.includes('18 ratings'));
  assert.ok(html.includes('Tutorial rating'));

  // The two dimensions are distinct: food block carries food numbers, tutorial
  // block carries tutorial numbers.
  const foodBlock = html.slice(
    html.indexOf('data-rating-dimension="food"'),
    html.indexOf('data-rating-dimension="tutorial"'),
  );
  assert.ok(foodBlock.includes('data-rating-average="4.7"'));
  assert.ok(foodBlock.includes('data-rating-count="26"'));
  assert.equal(foodBlock.includes('4.6'), false);
  const tutorialBlock = html.slice(html.indexOf('data-rating-dimension="tutorial"'));
  assert.ok(tutorialBlock.includes('data-rating-average="4.6"'));
  assert.ok(tutorialBlock.includes('data-rating-count="18"'));

  // Persian output keeps both dimensions, labels and numeric data attributes.
  const fa = loadRecipeDetailPage(db, RICE, { locale: 'fa' });
  const htmlFa = renderRecipeDetailView(fa);
  assert.ok(htmlFa.includes('data-rating-dimension="food"'));
  assert.ok(htmlFa.includes('data-rating-dimension="tutorial"'));
  assert.ok(htmlFa.includes('data-rating-average="4.7"'));
  assert.ok(htmlFa.includes('data-rating-count="26"'));
  assert.ok(htmlFa.includes('امتیاز غذا'));
  assert.ok(htmlFa.includes('امتیاز آموزش'));
  assert.ok(htmlFa.includes('۴٫۷'));
  assert.ok(htmlFa.includes('۲۶ امتیاز'));
  assert.ok(htmlFa.includes('۴٫۶'));
  assert.ok(htmlFa.includes('۱۸ امتیاز'));
});

test('rendered recipe detail includes every section, RTL root and escapes content', (t) => {
  const { db } = seededDatabase(t);
  const data = loadRecipeDetailPage(db, RICE, { locale: 'en' });
  const html = renderRecipeDetailView(data);

  assert.ok(html.startsWith('<article class="recipe-detail" dir="ltr" lang="en"'));
  assert.ok(html.includes('data-recipe-detail="true"'));
  assert.ok(html.includes('data-slug="persian-saffron-rice"'));
  assert.ok(html.includes('<h1 class="recipe-detail__title">Persian Saffron Rice</h1>'));
  assert.ok(html.includes('data-meta="origin"'));
  assert.ok(html.includes('data-meta="category"'));
  assert.ok(html.includes('data-meta="difficulty"'));
  assert.ok(html.includes('data-meta="times"'));
  assert.ok(html.includes('/en/cook/persian-saffron-rice'));
  assert.ok(html.includes('Start cooking mode'));

  // About / cultural background.
  assert.ok(html.includes('Cultural background'));
  assert.ok(html.includes('Persian hospitality'));

  // Ingredient list composite (scaling + unit toggle).
  assert.ok(html.includes('data-ingredient-list="true"'));
  assert.ok(html.includes('data-base-servings="4"'));
  assert.ok(html.includes('data-servings="4"'));
  assert.ok(html.includes('data-action="increase-servings"'));
  assert.ok(html.includes('data-action="set-unit-system"'));
  assert.ok(html.includes('basmati rice'));
  assert.ok(html.includes('data-unit-system="metric"'));

  // Method steps in order with durations, tips and safety notes.
  assert.ok(html.includes('data-steps="true"'));
  assert.ok(html.includes('data-step-position="1"'));
  assert.ok(html.includes('data-step-position="4"'));
  assert.ok(html.includes('20 min'));
  assert.ok(html.includes('Soaking shortens the cooking time'));
  assert.ok(html.includes('Safety note'));
  assert.ok(html.includes('Steam from a boiling pot causes burns'));

  // Nutrition panel with per-serving and total values.
  assert.ok(html.includes('data-nutrition-panel="true"'));
  assert.ok(html.includes('data-nutrition-accuracy="estimated"'));
  assert.ok(html.includes('data-nutrient-code="calories"'));
  assert.ok(html.includes('data-nutrient-per-serving="340"'));
  assert.ok(html.includes('data-nutrient-total="1360"'));
  assert.ok(html.includes('Estimated values'));

  // Tags, attribution and last-reviewed date.
  assert.ok(html.includes('data-tags="true"'));
  assert.ok(html.includes('data-tag-slug="traditional"'));
  assert.ok(html.includes('data-source-attribution="true"'));
  assert.ok(html.includes('Cookella editorial team, adapted from classic Persian home cooking.'));
  assert.ok(html.includes('data-last-reviewed="'));
  assert.ok(html.includes('Last reviewed'));
  assert.ok(html.includes('<time datetime="'));

  // Persian root is RTL with lang="fa" and Persian chrome.
  const fa = renderRecipeDetailView(loadRecipeDetailPage(db, RICE, { locale: 'fa' }));
  assert.ok(fa.startsWith('<article class="recipe-detail" dir="rtl" lang="fa"'));
  assert.ok(fa.includes('data-locale="fa"'));
  assert.ok(fa.includes('<h1 class="recipe-detail__title">برنج زعفرانی</h1>'));
  assert.ok(fa.includes('روش تهیه'));
  assert.ok(fa.includes('ارزش غذایی'));
  assert.ok(fa.includes('مواد اولیه'));
  assert.ok(fa.includes('شروع حالت پخت'));
  assert.ok(!fa.includes('dir="ltr"'));

  // User-provided text is escaped.
  const evil = '<script>alert("x")</script> & more';
  db.prepare('UPDATE recipes SET description_en = ? WHERE slug = ?').run(evil, RICE);
  db.prepare(
    "UPDATE recipe_translations SET description = ? WHERE locale = 'en' AND recipe_id = (SELECT id FROM recipes WHERE slug = ?)",
  ).run(evil, RICE);
  const escaped = renderRecipeDetailView(loadRecipeDetailPage(db, RICE, { locale: 'en' }));
  assert.ok(escaped.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; more'));
  assert.equal(escaped.includes('<script>alert("x")</script>'), false);
});

/* -------------------------------------------------------------------------- */
/* Source scans                                                               */
/* -------------------------------------------------------------------------- */

test('recipe detail page lives under [locale], imports no SQL and uses only the service layer', () => {
  assert.match(PAGE_FILE.pathname, /\/\[locale\]\/recipes\/\[slug\]\/page\.tsx$/);
  const source = read(PAGE_FILE);

  // Imports the next/navigation 404 helper and the detail service loader.
  assert.match(source, /import\s*\{\s*notFound\s*\}\s*from\s*['"]next\/navigation['"]/);
  assert.match(
    source,
    /from ['"][^'"]*server\/domain\/recipes\/detail-page\.ts['"]/,
  );
  assert.ok(source.includes('loadRecipeDetailPage'));
  assert.ok(source.includes("if (data.status === 'not-found') notFound();"));
  assert.match(source, /export const dynamic = 'force-dynamic'/);
  assert.ok(source.includes('viewModel'));

  // No SQL, no direct sqlite handle, no repository imports.
  for (const pattern of SQL_PATTERNS) {
    assert.doesNotMatch(source, pattern, `page must not match ${pattern}`);
  }
  assert.doesNotMatch(source, /from ['"][^'"]*server\/repositories\//);

  // Every server import is the service layer, view-model types, view-model
  // dictionary, the database connection helper, SEO metadata or locale helpers.
  const serverImports = [...source.matchAll(/from ['"]([^'"]*server\/[^'"]+)['"]/g)].map(
    (match) => match[1],
  );
  assert.ok(serverImports.length >= 4, 'page should import the service layer');
  const allowed = [
    /server\/domain\/recipes\/detail-page\.ts$/,
    /server\/domain\/recipes\/detail-strings\.ts$/,
    /server\/domain\/recipes\/view-model\.ts$/,
    /server\/domain\/seo\/index\.ts$/,
    /server\/db\/discovery-database\.ts$/,
    /server\/i18n\/locale\.ts$/,
  ];
  for (const specifier of serverImports) {
    assert.ok(
      allowed.some((pattern) => pattern.test(specifier)),
      `unexpected server import: ${specifier}`,
    );
  }

  // No SQL in any JSX inline style either: RTL-safe logical properties only.
  for (const pattern of [
    /\b(margin|padding)(Left|Right)\b/,
    /\b(textAlign)\s*:\s*['"](left|right)['"]/,
    /\b(left|right)\s*:\s*['"]/,
    /\bborder(Left|Right)\b/,
  ]) {
    assert.doesNotMatch(source, pattern, `page must use logical CSS properties only (${pattern})`);
  }
});

test('recipe detail service composes the repository and view-model without SQL', () => {
  const source = read(SERVICE_FILE);
  assert.ok(source.includes("from '../../repositories/recipe-detail.repository.ts'"));
  assert.ok(source.includes("from './view-model.ts'"));
  assert.ok(source.includes('new RecipeDetailRepository(db)'));
  assert.ok(source.includes('buildRecipeViewModel'));
  assert.ok(source.includes('createIngredientListState'));
  for (const pattern of [
    /\.prepare\s*\(/,
    /\.exec\s*\(/,
    /new\s+DatabaseSync/,
    /\bSELECT\b/,
    /\bINSERT\s+INTO\b/i,
    /\bDELETE\s+FROM\b/i,
    /new\s+DatabaseSync/,
  ]) {
    assert.doesNotMatch(source, pattern, `service must not match ${pattern}`);
  }
});

test('recipe detail repository is the only module carrying SQL for the page', () => {
  const source = read(REPOSITORY_FILE);
  assert.ok(source.includes('FROM recipes r'));
  assert.ok(source.includes('FROM ingredients'));
  assert.ok(source.includes('FROM steps'));
  assert.ok(source.includes('FROM recipe_tags rt'));
  assert.ok(source.includes('FROM recipe_translations'));
  assert.ok(source.includes('FROM ratings'));
  assert.ok(source.includes("r.status = 'published'"));
  assert.ok(source.includes('r.deleted_at IS NULL'));
  assert.ok(source.includes('.prepare('));
  assert.doesNotMatch(source, /\.exec\s*\(/);
});
