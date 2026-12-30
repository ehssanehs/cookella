/**
 * Tests for src/server/domain/recipes/view-model.ts (PRD section 5, referenced
 * as section 4.1 in the delivery plan; also 13.2, 21 and 22).
 *
 *  - dictionary parity and label-key resolution for dietary flags / allergens
 *  - pure builder over injected fixture objects (no database, frozen input)
 *  - per-serving nutrition that scales linearly with selected servings
 *  - independent food and tutorial ratings with average, count, distribution
 *  - a seeded recipe loaded from a fresh temporary SQLite database, built in
 *    both locales with every section 4.1 field present and non-empty
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { runSeed, TRANSLATION_REVIEWED_AT } from '../scripts/seed.ts';
import {
  ALLERGEN_CODES,
  ALLERGEN_LABEL_KEYS,
  DIETARY_FLAG_CODES,
  DIETARY_FLAG_LABEL_KEYS,
  DIFFICULTIES,
  DIFFICULTY_LABEL_KEYS,
  NUTRIENT_CODES,
  NUTRIENT_DEFINITIONS,
  NUTRITION_ACCURACY_LABEL_KEYS,
  RECIPE_VIEW_DICTIONARY,
  RECIPE_VIEW_MESSAGE_KEYS,
  UNKNOWN_ALLERGEN_LABEL_KEY,
  UNKNOWN_DIETARY_LABEL_KEY,
  buildRecipeViewModel,
  describeAllergen,
  describeDietaryFlag,
  getRecipeViewStrings,
  isRecipeViewMessageKey,
  resolveRecipeViewLabel,
  tRecipeView,
} from '../src/server/domain/recipes/view-model.ts';

const VIEW_MODEL_SOURCE = fileURLToPath(
  new URL('../src/server/domain/recipes/view-model.ts', import.meta.url),
);

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function makeFixture() {
  return deepFreeze({
    recipe: {
      id: 42,
      slug: 'test-herb-stew',
      status: 'published',
      names: { en: 'Test Herb Stew', fa: 'خورش سبزی آزمایشی' },
      description: {
        en: 'A fragrant herb stew for testing.',
        fa: 'یک خورش سبزی معطر برای آزمون.',
      },
      culturalBackground: {
        en: 'Cooked on cool evenings in the mountains.',
        fa: 'در شب‌های خنک کوهستان پخته می‌شود.',
      },
      difficulty: 'medium',
      prepMinutes: 30,
      cookMinutes: 90,
      totalMinutes: 120,
      servings: 4,
      servingUnit: 'servings',
      nutrition: {
        calories: 420,
        protein_g: 28,
        carbs_g: 24,
        fat_g: 22,
      },
      dietaryFlags: ['gluten-free', 'high-protein'],
      allergens: ['milk', 'nuts'],
      sourceAttribution: 'Cookella editorial team, adapted from home cooking.',
      sourceUrl: 'https://cookella.example/sources/herb-stew',
      imageUrl: null,
      isPremium: false,
      isFeatured: true,
      publishedAt: '2026-02-01T08:00:00.000Z',
      lastReviewedAt: '2026-01-10T12:00:00.000Z',
      foodRating: {
        average: 4.7,
        count: 10,
        distribution: { 1: 0, 2: 0, 3: 1, 4: 1, 5: 8 },
      },
      tutorialRating: {
        average: 4.67,
        count: 6,
        distribution: { 1: 0, 2: 0, 3: 0, 4: 2, 5: 4 },
      },
    },
    origin: {
      country: {
        id: 7,
        code: 'IR',
        slug: 'iran',
        names: { en: 'Iran', fa: 'ایران' },
        flagEmoji: '🇮🇷',
      },
      region: {
        id: 9,
        slug: 'gilan',
        names: { en: 'Gilan', fa: 'گیلان' },
      },
    },
    category: {
      id: 3,
      slug: 'main-courses',
      names: { en: 'Main Courses', fa: 'غذای اصلی' },
      description: {
        en: 'Hearty centrepieces.',
        fa: 'غذاهای اصلی سیرکننده.',
      },
    },
    tags: [
      { id: 1, slug: 'traditional', names: { en: 'Traditional', fa: 'سنتی' }, kind: 'general' },
      { id: 2, slug: 'one-pot', names: { en: 'One-pot', fa: 'تک‌قابلمه' }, kind: 'technique' },
    ],
  });
}

/* -------------------------------------------------------------------------- */
/* 1. Dictionary and label mapping                                            */
/* -------------------------------------------------------------------------- */

test('recipe view dictionary defines every key with non-empty English and Persian text', () => {
  for (const key of RECIPE_VIEW_MESSAGE_KEYS) {
    assert.equal(isRecipeViewMessageKey(key), true);
    const en = RECIPE_VIEW_DICTIONARY.en[key];
    const fa = RECIPE_VIEW_DICTIONARY.fa[key];
    assert.equal(typeof en, 'string', `missing English string for ${key}`);
    assert.equal(typeof fa, 'string', `missing Persian string for ${key}`);
    assert.ok(en.trim().length > 0, `empty English string for ${key}`);
    assert.ok(fa.trim().length > 0, `empty Persian string for ${key}`);
    assert.match(fa, /[\u0600-\u06FF]/, `Persian string for ${key} must be Persian`);
  }
  assert.deepEqual(
    Object.keys(RECIPE_VIEW_DICTIONARY.en).sort(),
    Object.keys(RECIPE_VIEW_DICTIONARY.fa).sort(),
  );
  assert.equal(isRecipeViewMessageKey('not.a.key'), false);
  assert.deepEqual(getRecipeViewStrings('fa'), RECIPE_VIEW_DICTIONARY.fa);
  assert.deepEqual(getRecipeViewStrings('unknown'), RECIPE_VIEW_DICTIONARY.en);
  assert.equal(tRecipeView('fa', 'time.minutes', { minutes: 30 }), '30 دقیقه');
  assert.equal(tRecipeView('en', 'servings.label', { servings: 4 }), 'Serves 4');
  // Missing placeholder variables stay as tokens instead of printing undefined.
  assert.equal(tRecipeView('en', 'servings.label'), 'Serves {servings}');
});

test('every label-key mapping points at a dictionary key in both locales', () => {
  const mappings = [
    ...Object.values(DIFFICULTY_LABEL_KEYS),
    ...Object.values(DIETARY_FLAG_LABEL_KEYS),
    ...Object.values(ALLERGEN_LABEL_KEYS),
    ...Object.values(NUTRITION_ACCURACY_LABEL_KEYS),
    ...Object.values(NUTRIENT_DEFINITIONS).map((entry) => entry.labelKey),
    UNKNOWN_DIETARY_LABEL_KEY,
    UNKNOWN_ALLERGEN_LABEL_KEY,
  ];
  for (const key of mappings) {
    assert.equal(isRecipeViewMessageKey(key), true, `unknown key ${key}`);
    assert.ok(RECIPE_VIEW_DICTIONARY.en[key].trim().length > 0);
    assert.ok(RECIPE_VIEW_DICTIONARY.fa[key].trim().length > 0);
  }
  assert.deepEqual(
    Object.keys(DIETARY_FLAG_LABEL_KEYS).sort(),
    [...DIETARY_FLAG_CODES].sort(),
  );
  assert.deepEqual(
    Object.keys(ALLERGEN_LABEL_KEYS).sort(),
    [...ALLERGEN_CODES].sort(),
  );
  assert.deepEqual(Object.keys(DIFFICULTY_LABEL_KEYS).sort(), [...DIFFICULTIES].sort());
  assert.deepEqual(
    Object.keys(NUTRIENT_DEFINITIONS).sort(),
    [...NUTRIENT_CODES].sort(),
  );

  const label = resolveRecipeViewLabel('fa', 'allergen.milk');
  assert.equal(label.key, 'allergen.milk');
  assert.equal(label.label, RECIPE_VIEW_DICTIONARY.fa['allergen.milk']);
  assert.equal(resolveRecipeViewLabel('zz', 'allergen.milk').label, 'Milk');
});

test('describeDietaryFlag and describeAllergen resolve to localized dictionary keys', () => {
  const milkEn = describeAllergen('en', 'milk');
  const milkFa = describeAllergen('fa', 'milk');
  assert.equal(milkEn.labelKey, 'allergen.milk');
  assert.equal(milkEn.label, 'Milk');
  assert.equal(milkFa.labelKey, 'allergen.milk');
  assert.equal(milkFa.label, RECIPE_VIEW_DICTIONARY.fa['allergen.milk']);
  assert.equal(milkEn.known, true);
  assert.equal(milkFa.known, true);

  const glutenFree = describeDietaryFlag('fa', 'gluten-free');
  assert.equal(glutenFree.labelKey, 'dietary.gluten-free');
  assert.equal(glutenFree.label, RECIPE_VIEW_DICTIONARY.fa['dietary.gluten-free']);
  assert.equal(glutenFree.known, true);

  const unknownFlag = describeDietaryFlag('en', 'mystery-flag');
  assert.equal(unknownFlag.known, false);
  assert.equal(unknownFlag.labelKey, 'dietary.unknown');
  assert.equal(unknownFlag.label, RECIPE_VIEW_DICTIONARY.en['dietary.unknown']);

  const unknownAllergen = describeAllergen('fa', 'mystery-allergen');
  assert.equal(unknownAllergen.known, false);
  assert.equal(unknownAllergen.labelKey, 'allergen.unknown');
  assert.equal(unknownAllergen.label, RECIPE_VIEW_DICTIONARY.fa['allergen.unknown']);
});

/* -------------------------------------------------------------------------- */
/* 2. Pure builder over fixtures                                              */
/* -------------------------------------------------------------------------- */

test('buildRecipeViewModel is pure over injected fixture data with no database and no input mutation', () => {
  const source = readFileSync(VIEW_MODEL_SOURCE, 'utf8');
  assert.equal(/node:sqlite|DatabaseSync|node:fs/.test(source), false, 'view-model must not touch a database or filesystem');
  assert.equal(/Date\.now\(|new Date\(\)/.test(source), false, 'view-model must not read the clock');

  const fixture = makeFixture();
  const snapshot = JSON.parse(JSON.stringify(fixture));

  const first = buildRecipeViewModel(fixture, { locale: 'en' });
  const second = buildRecipeViewModel(fixture, { locale: 'en' });

  assert.deepEqual(first, second, 'same input must produce the same output');
  assert.deepEqual(JSON.parse(JSON.stringify(fixture)), snapshot, 'input must not be mutated');
  assert.equal(Object.isFrozen(first), true, 'result should be immutable');
  assert.equal(Object.isFrozen(first.nutrition.perServing), true);
});

test('fixture view-model exposes localized names, origin, category, times, difficulty, servings and source in both locales', () => {
  const fixture = makeFixture();
  const en = buildRecipeViewModel(fixture, { locale: 'en' });
  const fa = buildRecipeViewModel(fixture, { locale: 'fa' });

  assert.equal(en.locale, 'en');
  assert.equal(en.direction, 'ltr');
  assert.equal(fa.locale, 'fa');
  assert.equal(fa.direction, 'rtl');

  assert.equal(en.id, 42);
  assert.equal(en.slug, 'test-herb-stew');
  assert.equal(en.name, 'Test Herb Stew');
  assert.equal(fa.name, 'خورش سبزی آزمایشی');
  assert.deepEqual(en.localizedNames, {
    en: 'Test Herb Stew',
    fa: 'خورش سبزی آزمایشی',
  });

  assert.equal(en.origin.country.name, 'Iran');
  assert.equal(fa.origin.country.name, 'ایران');
  assert.equal(en.origin.country.code, 'IR');
  assert.equal(en.origin.country.flagEmoji, '🇮🇷');
  assert.equal(en.origin.region.name, 'Gilan');
  assert.equal(fa.origin.region.name, 'گیلان');

  assert.equal(en.category.slug, 'main-courses');
  assert.equal(en.category.name, 'Main Courses');
  assert.equal(fa.category.name, 'غذای اصلی');
  assert.equal(en.category.description, 'Hearty centrepieces.');
  assert.equal(fa.category.description, 'غذاهای اصلی سیرکننده.');

  assert.equal(en.description, 'A fragrant herb stew for testing.');
  assert.equal(fa.description, 'یک خورش سبزی معطر برای آزمون.');
  assert.equal(en.culturalBackground, 'Cooked on cool evenings in the mountains.');
  assert.equal(fa.culturalBackground, 'در شب‌های خنک کوهستان پخته می‌شود.');

  assert.deepEqual(
    { prep: en.times.prepMinutes, cook: en.times.cookMinutes, total: en.times.totalMinutes },
    { prep: 30, cook: 90, total: 120 },
  );
  assert.equal(en.times.prepLabel, '30 min');
  assert.equal(fa.times.cookLabel, '90 دقیقه');
  assert.equal(en.difficulty.code, 'medium');
  assert.equal(en.difficulty.labelKey, 'difficulty.medium');
  assert.equal(en.difficulty.label, 'Medium');
  assert.equal(fa.difficulty.label, 'متوسط');

  assert.equal(en.baseServings, 4);
  assert.equal(en.servings, 4);
  assert.equal(en.scale, 1);
  assert.equal(en.servingUnit, 'servings');
  assert.equal(en.servingsLabel, 'Serves 4');
  assert.equal(fa.servingsLabel, 'برای 4 نفر');

  assert.equal(en.sourceAttribution, 'Cookella editorial team, adapted from home cooking.');
  assert.equal(en.source.url, 'https://cookella.example/sources/herb-stew');
  assert.equal(en.source.labelKey, 'source.label');
  assert.equal(en.source.label, 'Source');
  assert.equal(fa.source.label, RECIPE_VIEW_DICTIONARY.fa['source.label']);
  assert.equal(en.lastReviewedAt, '2026-01-10T12:00:00.000Z');
  assert.equal(en.lastReviewedAtLabel, 'Last reviewed');
  assert.equal(fa.lastReviewedAtLabel, 'آخرین بازبینی');
  assert.ok(en.lastReviewedAtFormatted.length > 0);
  assert.ok(fa.lastReviewedAtFormatted.length > 0);
  assert.notEqual(fa.lastReviewedAtFormatted, en.lastReviewedAtFormatted);

  assert.equal(en.isFeatured, true);
  assert.equal(en.isPremium, false);

  assert.equal(en.tags.length, 2);
  assert.equal(en.tags[0].name, 'Traditional');
  assert.equal(fa.tags[0].name, 'سنتی');
  assert.equal(en.tags[1].kind, 'technique');
});

test('approved translations override base fields while draft translations are ignored', () => {
  const base = makeFixture();
  const fixture = deepFreeze({
    ...base,
    recipe: {
      ...base.recipe,
      translations: {
        fa: {
          name: 'نام ترجمه‌شده',
          description: 'توضیح ترجمه‌شده',
          culturalBackground: 'پیشینه ترجمه‌شده',
          status: 'approved',
        },
        en: {
          name: 'Draft English Name',
          status: 'draft',
        },
      },
    },
  });
  const fa = buildRecipeViewModel(fixture, { locale: 'fa' });
  assert.equal(fa.name, 'نام ترجمه‌شده');
  assert.equal(fa.description, 'توضیح ترجمه‌شده');
  assert.equal(fa.culturalBackground, 'پیشینه ترجمه‌شده');
  assert.equal(fa.localizedNames.fa, 'نام ترجمه‌شده');

  const en = buildRecipeViewModel(fixture, { locale: 'en' });
  assert.equal(en.name, 'Test Herb Stew');
  assert.equal(en.description, 'A fragrant herb stew for testing.');
});

test('dietary flag and allergen view items resolve to localized dictionary keys and labels', () => {
  const fixture = deepFreeze({
    ...makeFixture(),
    recipe: {
      ...makeFixture().recipe,
      dietaryFlags: ['gluten-free', 'high-protein', 'mystery-flag'],
      allergens: ['milk', 'nuts', 'mystery-allergen'],
    },
  });

  for (const locale of ['en', 'fa']) {
    const vm = buildRecipeViewModel(fixture, { locale });
    const strings = RECIPE_VIEW_DICTIONARY[locale];

    assert.equal(vm.dietaryFlags.length, 3);
    assert.equal(vm.allergens.length, 3);

    for (const item of [...vm.dietaryFlags, ...vm.allergens]) {
      assert.equal(isRecipeViewMessageKey(item.labelKey), true);
      assert.equal(item.label, strings[item.labelKey]);
      assert.ok(item.label.trim().length > 0);
    }

    assert.equal(vm.dietaryFlags[0].code, 'gluten-free');
    assert.equal(vm.dietaryFlags[0].labelKey, 'dietary.gluten-free');
    assert.equal(vm.dietaryFlags[0].known, true);
    assert.equal(vm.allergens[0].code, 'milk');
    assert.equal(vm.allergens[0].labelKey, 'allergen.milk');
    assert.equal(vm.allergens[0].known, true);
    assert.equal(vm.dietaryFlags[2].known, false);
    assert.equal(vm.dietaryFlags[2].labelKey, 'dietary.unknown');
    assert.equal(vm.allergens[2].known, false);
    assert.equal(vm.allergens[2].labelKey, 'allergen.unknown');
  }

  const en = buildRecipeViewModel(fixture, { locale: 'en' });
  const fa = buildRecipeViewModel(fixture, { locale: 'fa' });
  assert.equal(en.dietaryFlags[0].label, 'Gluten-free');
  assert.equal(fa.dietaryFlags[0].label, 'بدون گلوتن');
  assert.equal(en.allergens[0].label, 'Milk');
  assert.equal(fa.allergens[0].label, 'شیر');
  assert.notEqual(en.allergens[1].label, fa.allergens[1].label);
});

/* -------------------------------------------------------------------------- */
/* 3. Ratings                                                                 */
/* -------------------------------------------------------------------------- */

test('food rating and tutorial rating each carry average, count and 1-5 distribution independently', () => {
  const fixture = makeFixture();
  const en = buildRecipeViewModel(fixture, { locale: 'en' });
  const fa = buildRecipeViewModel(fixture, { locale: 'fa' });

  for (const [vm, strings] of [
    [en, RECIPE_VIEW_DICTIONARY.en],
    [fa, RECIPE_VIEW_DICTIONARY.fa],
  ]) {
    for (const [dimension, rating] of [
      ['food', vm.foodRating],
      ['tutorial', vm.tutorialRating],
    ]) {
      assert.equal(rating.dimension, dimension);
      assert.equal(rating.label, strings[rating.labelKey]);
      assert.equal(typeof rating.average, 'number');
      assert.equal(typeof rating.count, 'number');
      assert.ok(Number.isFinite(rating.average));
      assert.ok(Number.isInteger(rating.count));
      assert.ok(rating.average >= 0 && rating.average <= 5);
      assert.ok(rating.count > 0);
      assert.equal(rating.hasRatings, true);
      assert.deepEqual(Object.keys(rating.distribution).sort(), ['1', '2', '3', '4', '5']);
      for (const star of ['1', '2', '3', '4', '5']) {
        assert.equal(typeof rating.distribution[star], 'number');
        assert.ok(Number.isInteger(rating.distribution[star]));
        assert.ok(rating.distribution[star] >= 0);
      }
      const sum = Object.values(rating.distribution).reduce((a, b) => a + b, 0);
      assert.equal(rating.distributionTotal, sum);
      assert.equal(sum, rating.count, 'fixture distribution should sum to count');
    }
  }

  // The two dimensions stay independent.
  assert.equal(en.foodRating.average, 4.7);
  assert.equal(en.foodRating.count, 10);
  assert.equal(en.tutorialRating.average, 4.67);
  assert.equal(en.tutorialRating.count, 6);
  assert.equal(en.foodRating.distribution[5], 8);
  assert.equal(en.tutorialRating.distribution[5], 4);
  assert.notDeepEqual(en.foodRating.distribution, en.tutorialRating.distribution);
  assert.equal(en.foodRating.labelKey, 'rating.food');
  assert.equal(en.tutorialRating.labelKey, 'rating.tutorial');
  assert.equal(en.foodRating.label, 'Food rating');
  assert.equal(fa.tutorialRating.label, RECIPE_VIEW_DICTIONARY.fa['rating.tutorial']);
});

test('missing distribution buckets default to zero and unrated recipes report hasRatings false', () => {
  const base = makeFixture();
  const fixture = deepFreeze({
    ...base,
    recipe: {
      ...base.recipe,
      foodRating: { average: 4.2, count: 3, distribution: { 5: 2, 4: 1 } },
      tutorialRating: { average: 0, count: 0 },
    },
  });
  const vm = buildRecipeViewModel(fixture, { locale: 'en' });
  assert.deepEqual(vm.foodRating.distribution, { 1: 0, 2: 0, 3: 0, 4: 1, 5: 2 });
  assert.equal(vm.foodRating.distributionTotal, 3);
  assert.equal(vm.foodRating.hasRatings, true);
  assert.deepEqual(vm.tutorialRating.distribution, { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 });
  assert.equal(vm.tutorialRating.distributionTotal, 0);
  assert.equal(vm.tutorialRating.hasRatings, false);
  assert.equal(vm.tutorialRating.average, 0);
  assert.equal(vm.tutorialRating.count, 0);
});

/* -------------------------------------------------------------------------- */
/* 4. Nutrition per serving and scaling                                       */
/* -------------------------------------------------------------------------- */

test('nutrition values are expressed per serving and total scales linearly with selected servings', () => {
  const fixture = makeFixture();
  const perServingExpected = { calories: 420, protein_g: 28, carbs_g: 24, fat_g: 22 };

  const at2 = buildRecipeViewModel(fixture, { locale: 'en', servings: 2 });
  const at4 = buildRecipeViewModel(fixture, { locale: 'en', servings: 4 });
  const at8 = buildRecipeViewModel(fixture, { locale: 'en', servings: 8 });

  for (const code of Object.keys(perServingExpected)) {
    // Per-serving values never change with the selected serving count.
    assert.equal(at2.nutrition.perServing[code], perServingExpected[code]);
    assert.equal(at4.nutrition.perServing[code], perServingExpected[code]);
    assert.equal(at8.nutrition.perServing[code], perServingExpected[code]);

    // Totals are per-serving × selected servings, and strictly linear.
    assert.equal(at2.nutrition.total[code], perServingExpected[code] * 2);
    assert.equal(at4.nutrition.total[code], perServingExpected[code] * 4);
    assert.equal(at8.nutrition.total[code], perServingExpected[code] * 8);
    assert.equal(at8.nutrition.total[code], at4.nutrition.total[code] * 2);
    assert.equal(at4.nutrition.total[code], at2.nutrition.total[code] * 2);
  }

  assert.equal(at4.servings, 4);
  assert.equal(at4.baseServings, 4);
  assert.equal(at4.scale, 1);
  assert.equal(at2.scale, 0.5);
  assert.equal(at8.scale, 2);
  assert.equal(at8.servingsLabel, 'Serves 8');
  assert.equal(at8.nutrition.selectedServings, 8);
  assert.equal(at8.nutrition.baseServings, 4);

  assert.equal(at4.nutrition.items.length, 4);
  assert.deepEqual(
    at4.nutrition.items.map((item) => item.code),
    ['calories', 'protein_g', 'carbs_g', 'fat_g'],
  );
  for (const item of at8.nutrition.items) {
    assert.equal(item.perServing, at8.nutrition.perServing[item.code]);
    assert.equal(item.total, at8.nutrition.total[item.code]);
    assert.equal(typeof item.labelKey, 'string');
    assert.ok(isRecipeViewMessageKey(item.labelKey));
    assert.equal(item.label, RECIPE_VIEW_DICTIONARY.en[item.labelKey]);
    assert.ok(item.unit.length > 0);
  }
  assert.equal(at4.nutrition.accuracy, 'estimated');
  assert.equal(at4.nutrition.accuracyLabel, 'Estimated values');
  assert.equal(
    buildRecipeViewModel(fixture, { locale: 'fa' }).nutrition.accuracyLabel,
    RECIPE_VIEW_DICTIONARY.fa['nutrition.accuracy.estimated'],
  );
});

test('per_recipe nutrition is divided by base servings before scaling; semantics are frozen at wiring time', () => {
  const fixture = deepFreeze({
    ...makeFixture(),
    recipe: {
      ...makeFixture().recipe,
      nutrition: { calories: 1680, protein_g: 112, carbs_g: 96, fat_g: 88 },
      servings: 4,
    },
  });
  const options = { locale: 'en', nutritionBasis: 'per_recipe', nutritionAccuracy: 'verified' };
  const at4 = buildRecipeViewModel(fixture, { ...options, servings: 4 });
  const at6 = buildRecipeViewModel(fixture, { ...options, servings: 6 });
  const at8 = buildRecipeViewModel(fixture, { ...options, servings: 8 });

  assert.equal(at4.nutrition.basis, 'per_recipe');
  assert.equal(at4.nutrition.accuracy, 'verified');
  assert.equal(at4.nutrition.accuracyLabel, 'Verified values');
  assert.equal(at4.nutrition.perServing.calories, 420);
  assert.equal(at4.nutrition.total.calories, 1680);

  assert.equal(at6.nutrition.perServing.calories, 420);
  assert.equal(at6.nutrition.total.calories, 2520); // 420 × 6
  assert.equal(at8.nutrition.perServing.calories, 420);
  assert.equal(at8.nutrition.total.calories, 3360); // 420 × 8

  assert.equal(at6.nutrition.total.protein_g, 168); // 112 / 4 × 6
  assert.equal(at8.nutrition.total.protein_g, 224);
  assert.equal(at8.nutrition.total.calories, at4.nutrition.total.calories * 2);
  assert.equal(at6.nutrition.total.calories / at4.nutrition.total.calories, 6 / 4);
  assert.equal(at8.nutrition.total.protein_g / at4.nutrition.total.protein_g, 2);

  for (const code of ['calories', 'protein_g', 'carbs_g', 'fat_g']) {
    assert.equal(at6.nutrition.perServing[code], at4.nutrition.perServing[code]);
    assert.equal(
      at6.nutrition.total[code],
      at4.nutrition.perServing[code] * 6,
    );
  }
});

test('invalid serving selection falls back to base servings and total time is derived when absent', () => {
  const base = makeFixture();
  const fixture = deepFreeze({
    ...base,
    recipe: { ...base.recipe, totalMinutes: 0, prepMinutes: 15, cookMinutes: 45 },
  });
  for (const servings of [undefined, 0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
    const vm = buildRecipeViewModel(fixture, { locale: 'en', servings });
    assert.equal(vm.servings, 4);
    assert.equal(vm.scale, 1);
    assert.equal(vm.nutrition.total.calories, 420 * 4);
  }
  const vm = buildRecipeViewModel(fixture, { locale: 'en' });
  assert.equal(vm.times.totalMinutes, 60);
  assert.equal(vm.times.totalLabel, '60 min');
});

/* -------------------------------------------------------------------------- */
/* 5. Seeded recipe in a fresh database, both locales                        */
/* -------------------------------------------------------------------------- */

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-recipe-view-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  runSeed({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  return db;
}

function loadSeededRecipeInput(db, slug) {
  const row = db
    .prepare(
      `SELECT rc.*,
              c.id AS country_id, c.code AS country_code, c.slug AS country_slug,
              c.name_en AS country_name_en, c.name_fa AS country_name_fa,
              c.flag_emoji AS country_flag_emoji,
              rg.id AS region_id, rg.slug AS region_slug,
              rg.name_en AS region_name_en, rg.name_fa AS region_name_fa,
              cat.id AS category_id, cat.slug AS category_slug,
              cat.name_en AS category_name_en, cat.name_fa AS category_name_fa,
              cat.description_en AS category_description_en,
              cat.description_fa AS category_description_fa
         FROM recipes rc
         LEFT JOIN countries c ON c.id = rc.country_id
         LEFT JOIN regions rg ON rg.id = rc.region_id
         LEFT JOIN categories cat ON cat.id = rc.category_id
        WHERE rc.slug = ?`,
    )
    .get(slug);
  assert.ok(row, `seeded recipe ${slug} must exist`);

  const translations = db
    .prepare(
      `SELECT locale, name, description, cultural_background, status, reviewed_at
         FROM recipe_translations WHERE recipe_id = ?`,
    )
    .all(row.id);
  assert.equal(translations.length, 2);

  const tags = db
    .prepare(
      `SELECT t.id, t.slug, t.name_en, t.name_fa, t.kind
         FROM recipe_tags rt JOIN tags t ON t.id = rt.tag_id
        WHERE rt.recipe_id = ?
        ORDER BY t.id`,
    )
    .all(row.id);

  // Rating distributions come from the ratings table (empty in the seed, so
  // every bucket is zero while the aggregate average/count still ship).
  const ratingRows = db
    .prepare('SELECT food_rating, tutorial_rating FROM ratings WHERE recipe_id = ?')
    .all(row.id);
  const foodDistribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const tutorialDistribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const rating of ratingRows) {
    if (rating.food_rating !== null) foodDistribution[rating.food_rating] += 1;
    if (rating.tutorial_rating !== null) tutorialDistribution[rating.tutorial_rating] += 1;
  }

  const translationByLocale = Object.fromEntries(translations.map((t) => [t.locale, t]));
  const reviewedAt =
    translationByLocale.en?.reviewed_at ?? translationByLocale.fa?.reviewed_at ?? null;

  return {
    recipe: {
      id: Number(row.id),
      slug: row.slug,
      status: row.status,
      names: { en: row.name_en, fa: row.name_fa },
      description: { en: row.description_en, fa: row.description_fa },
      culturalBackground: {
        en: row.cultural_background_en,
        fa: row.cultural_background_fa,
      },
      translations: Object.fromEntries(
        translations.map((t) => [
          t.locale,
          {
            name: t.name,
            description: t.description,
            culturalBackground: t.cultural_background,
            status: t.status,
          },
        ]),
      ),
      difficulty: row.difficulty,
      prepMinutes: Number(row.prep_minutes),
      cookMinutes: Number(row.cook_minutes),
      totalMinutes: Number(row.total_minutes),
      servings: Number(row.servings),
      servingUnit: row.serving_unit,
      nutrition: JSON.parse(row.nutrition),
      dietaryFlags: JSON.parse(row.dietary_flags),
      allergens: JSON.parse(row.allergens),
      sourceAttribution: row.source_attribution,
      sourceUrl: row.source_url,
      imageUrl: row.image_url,
      isPremium: Number(row.is_premium) === 1,
      isFeatured: Number(row.is_featured) === 1,
      publishedAt: row.published_at,
      lastReviewedAt: reviewedAt,
      foodRating: {
        average: Number(row.food_rating_avg),
        count: Number(row.food_rating_count),
        distribution: foodDistribution,
      },
      tutorialRating: {
        average: Number(row.tutorial_rating_avg),
        count: Number(row.tutorial_rating_count),
        distribution: tutorialDistribution,
      },
    },
    origin: {
      country:
        row.country_id === null
          ? null
          : {
              id: Number(row.country_id),
              code: row.country_code,
              slug: row.country_slug,
              names: { en: row.country_name_en, fa: row.country_name_fa },
              flagEmoji: row.country_flag_emoji,
            },
      region:
        row.region_id === null
          ? null
          : {
              id: Number(row.region_id),
              slug: row.region_slug,
              names: { en: row.region_name_en, fa: row.region_name_fa },
            },
    },
    category:
      row.category_id === null
        ? null
        : {
            id: Number(row.category_id),
            slug: row.category_slug,
            names: { en: row.category_name_en, fa: row.category_name_fa },
            description: {
              en: row.category_description_en,
              fa: row.category_description_fa,
            },
          },
    tags: tags.map((tag) => ({
      id: Number(tag.id),
      slug: tag.slug,
      names: { en: tag.name_en, fa: tag.name_fa },
      kind: tag.kind,
    })),
  };
}

test('seeded Persian Saffron Rice: every section 4.1 field is present and non-null in both locales', (t) => {
  const db = seededDatabase(t);
  const input = deepFreeze(loadSeededRecipeInput(db, 'persian-saffron-rice'));

  for (const locale of ['en', 'fa']) {
    const vm = buildRecipeViewModel(input, { locale });

    // Presence & non-null/non-empty checks for every section 4.1 field.
    assert.equal(vm.locale, locale);
    assert.equal(vm.direction, locale === 'fa' ? 'rtl' : 'ltr');
    assert.ok(Number.isInteger(vm.id) && vm.id > 0);
    assert.ok(vm.slug === 'persian-saffron-rice');
    assert.equal(typeof vm.name, 'string');
    assert.ok(vm.name.length > 0);
    assert.ok(vm.localizedNames.en.length > 0);
    assert.ok(vm.localizedNames.fa.length > 0);

    assert.ok(vm.origin.country, 'origin country must be present');
    assert.ok(vm.origin.country.name.length > 0);
    assert.ok(vm.origin.country.code.length === 2);
    assert.ok(vm.origin.region, 'origin region must be present');
    assert.ok(vm.origin.region.name.length > 0);

    assert.ok(vm.category, 'category must be present');
    assert.ok(vm.category.slug.length > 0);
    assert.ok(vm.category.name.length > 0);

    assert.equal(typeof vm.description, 'string');
    assert.ok(vm.description.length > 0);
    assert.equal(typeof vm.culturalBackground, 'string');
    assert.ok(vm.culturalBackground.length > 0);

    assert.ok(Number.isInteger(vm.times.prepMinutes) && vm.times.prepMinutes > 0);
    assert.ok(Number.isInteger(vm.times.cookMinutes) && vm.times.cookMinutes > 0);
    assert.ok(Number.isInteger(vm.times.totalMinutes) && vm.times.totalMinutes > 0);
    assert.equal(vm.times.totalMinutes, vm.times.prepMinutes + vm.times.cookMinutes);
    assert.ok(vm.times.prepLabel.length > 0);
    assert.ok(vm.times.cookLabel.length > 0);
    assert.ok(vm.times.totalLabel.length > 0);

    assert.equal(vm.difficulty.code, 'easy');
    assert.equal(vm.difficulty.known, true);
    assert.equal(vm.difficulty.labelKey, 'difficulty.easy');
    assert.ok(vm.difficulty.label.length > 0);

    assert.equal(vm.baseServings, 4);
    assert.equal(vm.servings, 4);
    assert.ok(vm.servingUnit.length > 0);
    assert.equal(vm.scale, 1);
    assert.ok(vm.servingsLabel.length > 0);

    assert.ok(vm.nutrition.items.length > 0);
    for (const code of ['calories', 'protein_g', 'carbs_g', 'fat_g']) {
      assert.equal(typeof vm.nutrition.perServing[code], 'number', `${locale} perServing.${code}`);
      assert.equal(typeof vm.nutrition.total[code], 'number', `${locale} total.${code}`);
      assert.ok(vm.nutrition.perServing[code] > 0);
      assert.ok(vm.nutrition.total[code] > 0);
    }
    assert.equal(vm.nutrition.perServing.calories, 340);
    assert.equal(vm.nutrition.total.calories, 340 * 4);
    assert.ok(vm.nutrition.accuracyLabel.length > 0);

    assert.ok(vm.dietaryFlags.length > 0, 'seeded recipe has dietary flags');
    for (const flag of vm.dietaryFlags) {
      assert.ok(flag.label.length > 0);
      assert.equal(isRecipeViewMessageKey(flag.labelKey), true);
      assert.equal(flag.label, RECIPE_VIEW_DICTIONARY[locale][flag.labelKey]);
      assert.equal(flag.known, true);
    }
    assert.deepEqual(
      vm.dietaryFlags.map((flag) => flag.code),
      ['vegetarian', 'gluten-free'],
    );

    assert.ok(vm.allergens.length > 0, 'seeded recipe has allergens');
    for (const allergen of vm.allergens) {
      assert.ok(allergen.label.length > 0);
      assert.equal(isRecipeViewMessageKey(allergen.labelKey), true);
      assert.equal(allergen.label, RECIPE_VIEW_DICTIONARY[locale][allergen.labelKey]);
      assert.equal(allergen.known, true);
    }
    assert.deepEqual(vm.allergens.map((allergen) => allergen.code), ['milk']);

    assert.ok(vm.tags.length > 0, 'seeded recipe has tags');
    for (const tag of vm.tags) {
      assert.ok(tag.slug.length > 0);
      assert.ok(tag.name.length > 0);
    }
    assert.deepEqual(
      vm.tags.map((tag) => tag.slug).sort(),
      ['gluten-free', 'holiday', 'traditional', 'vegetarian'],
    );

    for (const [dimension, rating] of [
      ['food', vm.foodRating],
      ['tutorial', vm.tutorialRating],
    ]) {
      assert.equal(rating.dimension, dimension);
      assert.ok(Number.isFinite(rating.average) && rating.average > 0);
      assert.ok(Number.isInteger(rating.count) && rating.count > 0);
      assert.deepEqual(Object.keys(rating.distribution).sort(), ['1', '2', '3', '4', '5']);
      for (const star of ['1', '2', '3', '4', '5']) {
        const count = rating.distribution[star];
        assert.equal(typeof count, 'number');
        assert.ok(Number.isFinite(count) && count >= 0);
      }
      assert.equal(typeof rating.distributionTotal, 'number');
      assert.equal(isRecipeViewMessageKey(rating.labelKey), true);
      assert.ok(rating.label.length > 0);
    }
    assert.equal(vm.foodRating.average, 4.7);
    assert.equal(vm.foodRating.count, 26);
    assert.equal(vm.tutorialRating.average, 4.6);
    assert.equal(vm.tutorialRating.count, 18);
    assert.notEqual(vm.tutorialRating.labelKey, vm.foodRating.labelKey);

    assert.equal(typeof vm.sourceAttribution, 'string');
    assert.ok(vm.sourceAttribution.length > 0);
    assert.equal(vm.sourceAttribution, input.recipe.sourceAttribution);
    assert.equal(vm.source.labelKey, 'source.label');
    assert.ok(vm.source.label.length > 0);

    assert.equal(vm.lastReviewedAt, TRANSLATION_REVIEWED_AT);
    assert.ok(vm.lastReviewedAtLabel.length > 0);
    assert.ok(vm.lastReviewedAtFormatted.length > 0);
    assert.equal(vm.sourceUrl, null);
    assert.equal(vm.imageUrl, null);

    // Sanity: nothing on the enumerated section 4.1 surface is null/undefined.
    const requiredNonNull = [
      vm.name,
      vm.locale,
      vm.direction,
      vm.slug,
      vm.localizedNames,
      vm.origin,
      vm.origin.country,
      vm.origin.region,
      vm.category,
      vm.description,
      vm.culturalBackground,
      vm.times,
      vm.difficulty,
      vm.nutrition,
      vm.dietaryFlags,
      vm.allergens,
      vm.tags,
      vm.foodRating,
      vm.tutorialRating,
      vm.source,
      vm.sourceAttribution,
      vm.lastReviewedAt,
      vm.lastReviewedAtLabel,
      vm.lastReviewedAtFormatted,
    ];
    for (const value of requiredNonNull) {
      assert.notEqual(value, null);
      assert.notEqual(value, undefined);
    }
  }

  // Locale-specific content really differs between the two builds.
  const en = buildRecipeViewModel(input, { locale: 'en' });
  const fa = buildRecipeViewModel(input, { locale: 'fa' });
  assert.equal(en.name, 'Persian Saffron Rice');
  assert.equal(fa.name, 'برنج زعفرانی');
  assert.equal(en.origin.country.name, 'Iran');
  assert.equal(fa.origin.country.name, 'ایران');
  assert.equal(en.origin.region.name, 'Tehran');
  assert.equal(fa.origin.region.name, 'تهران');
  assert.equal(en.category.name, 'Side Dishes');
  assert.equal(fa.category.name, 'مخلفات');
  assert.equal(en.dietaryFlags[1].label, 'Gluten-free');
  assert.equal(fa.dietaryFlags[1].label, 'بدون گلوتن');
  assert.equal(en.allergens[0].label, 'Milk');
  assert.equal(fa.allergens[0].label, 'شیر');
  assert.equal(en.tags.find((tag) => tag.slug === 'traditional').name, 'Traditional');
  assert.equal(fa.tags.find((tag) => tag.slug === 'traditional').name, 'سنتی');
  assert.equal(en.difficulty.label, 'Easy');
  assert.equal(fa.difficulty.label, 'آسان');
  assert.notEqual(en.description, fa.description);
  assert.notEqual(en.culturalBackground, fa.culturalBackground);
  assert.notEqual(en.lastReviewedAtFormatted, fa.lastReviewedAtFormatted);
  assert.equal(en.direction, 'ltr');
  assert.equal(fa.direction, 'rtl');

  // Seeded nutrition scales linearly with a selected serving count.
  const faAt8 = buildRecipeViewModel(input, { locale: 'fa', servings: 8 });
  const faAt4 = buildRecipeViewModel(input, { locale: 'fa', servings: 4 });
  const faAt2 = buildRecipeViewModel(input, { locale: 'fa', servings: 2 });
  for (const code of ['calories', 'protein_g', 'carbs_g', 'fat_g']) {
    assert.equal(faAt2.nutrition.perServing[code], faAt4.nutrition.perServing[code]);
    assert.equal(faAt8.nutrition.perServing[code], faAt4.nutrition.perServing[code]);
    assert.equal(faAt8.nutrition.total[code], faAt4.nutrition.total[code] * 2);
    assert.equal(faAt4.nutrition.total[code], faAt2.nutrition.total[code] * 2);
  }
  assert.equal(faAt8.servings, 8);
  assert.equal(faAt8.nutrition.total.calories, 340 * 8);
  assert.equal(faAt8.servingsLabel, 'برای 8 نفر');
});
