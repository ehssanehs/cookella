import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  MapShoppingRecipeCatalog,
  ShoppingError,
  ShoppingRepository,
} from '../src/server/repositories/shopping.repository.ts';
import {
  MealPlanError,
  aggregatePlanRecipeServings,
  buildMealPlanShoppingList,
  countInclusiveDays,
  enumerateMealPlanDates,
  generateMealPlanShoppingList,
  isMealPlanError,
  normalizeMealPlan,
  selectMealPlanEntries,
} from '../src/server/domain/meal-plans/index.ts';
import { handleShoppingRequest } from '../src/server/domain/shopping/routes.ts';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CATALOG = new MapShoppingRecipeCatalog([
  {
    id: 'r1',
    title: 'Herb Stew',
    servings: 4,
    ingredients: [
      { key: 'r1-rice', name: 'Rice', quantity: 200, unit: 'g', category: 'pantry' },
      { key: 'r1-tomato', name: 'Tomatoes', quantity: 2, unit: 'piece', category: 'produce' },
      { key: 'r1-oil', name: 'Olive Oil', quantity: 2, unit: 'tbsp', category: 'pantry' },
      { key: 'r1-salt', name: 'Salt', quantity: 1, unit: 'tsp', category: 'spices' },
    ],
  },
  {
    id: 'r2',
    title: 'Rice Bowl',
    servings: 2,
    ingredients: [
      // Lowercase name and "grams" alias must aggregate with r1's Rice.
      { key: 'r2-rice', name: 'rice', quantity: 100, unit: 'grams', category: 'pantry' },
      { key: 'r2-tomato', name: 'tomatoes', quantity: 1, unit: 'piece', category: 'produce' },
      { key: 'r2-salt', name: 'Salt', quantity: 1, unit: 'tsp', category: 'spices' },
    ],
  },
]);

function makeRepo() {
  const db = new DatabaseSync(':memory:');
  let current = new Date('2026-01-01T09:00:00.000Z');
  let nextId = 0;
  const repo = new ShoppingRepository(db, {
    now: () => new Date(current.getTime()),
    idFactory: () => `mp-${++nextId}`,
    catalog: CATALOG,
  });
  return { db, repo };
}

/** A one-week plan (Mon 2026-01-05 .. Sun 2026-01-11). */
function weeklyPlan() {
  return {
    id: 'plan-week-1',
    title: 'First week of January',
    startDate: '2026-01-05',
    endDate: '2026-01-11',
    householdSize: 4,
    entries: [
      { date: '2026-01-05', mealType: 'dinner', recipeId: 'r1', servings: 4 },
      { date: '2026-01-06', mealType: 'lunch', recipeId: 'r2', servings: 2 },
      { date: '2026-01-07', mealType: 'dinner', recipeId: 'r1', servings: 8 },
      { date: '2026-01-09', mealType: 'lunch', recipeId: 'r2', servings: 2 },
      { date: '2026-01-11', mealType: 'dinner', recipeId: 'r1', servings: 4 },
    ],
  };
}

function expectMealPlanError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof MealPlanError);
    assert.equal(isMealPlanError(error), true);
    assert.equal(error.code, code);
    return true;
  });
}

/* -------------------------------------------------------------------------- */
/* Plan validation and selection                                              */
/* -------------------------------------------------------------------------- */

test('meal plan normalizer validates dates, slots and servings', () => {
  const plan = normalizeMealPlan(weeklyPlan());
  assert.equal(plan.startDate, '2026-01-05');
  assert.equal(plan.endDate, '2026-01-11');
  assert.equal(plan.entries.length, 5);

  // Servings default to household size when omitted.
  const defaulted = normalizeMealPlan({
    title: 'Defaults',
    startDate: '2026-01-05',
    endDate: '2026-01-05',
    householdSize: 3,
    entries: [{ date: '2026-01-05', mealType: 'lunch', recipeId: 'r1' }],
  });
  assert.equal(defaulted.entries[0].servings, 3);

  expectMealPlanError(
    () => normalizeMealPlan({ ...weeklyPlan(), startDate: '2026-02-30' }),
    'INVALID_DATE',
  );
  expectMealPlanError(
    () => normalizeMealPlan({ ...weeklyPlan(), endDate: '2026-01-04' }),
    'INVALID_RANGE',
  );
  expectMealPlanError(
    () =>
      normalizeMealPlan({
        ...weeklyPlan(),
        entries: [{ date: '2026-02-01', mealType: 'lunch', recipeId: 'r1', servings: 2 }],
      }),
    'INVALID_PLAN',
  );
  expectMealPlanError(
    () =>
      normalizeMealPlan({
        ...weeklyPlan(),
        entries: [
          { date: '2026-01-05', mealType: 'lunch', recipeId: 'r1', servings: 2 },
          { date: '2026-01-05', mealType: 'lunch', recipeId: 'r1', servings: 4 },
        ],
      }),
    'INVALID_PLAN',
  );
  expectMealPlanError(
    () =>
      normalizeMealPlan({
        ...weeklyPlan(),
        entries: [{ date: '2026-01-05', mealType: 'lunch', recipeId: 'r1', servings: 0 }],
      }),
    'INVALID_PLAN',
  );
  expectMealPlanError(
    () =>
      normalizeMealPlan({
        ...weeklyPlan(),
        entries: [{ date: '2026-01-05', mealType: 'elevenses', recipeId: 'r1', servings: 2 }],
      }),
    'INVALID_PLAN',
  );
});

test('date range enumeration is inclusive and timezone-independent', () => {
  assert.equal(countInclusiveDays('2026-01-05', '2026-01-11'), 7);
  assert.equal(countInclusiveDays('2026-01-05', '2026-01-05'), 1);
  assert.deepEqual(enumerateMealPlanDates('2026-12-30', '2027-01-02'), [
    '2026-12-30',
    '2026-12-31',
    '2027-01-01',
    '2027-01-02',
  ]);
  expectMealPlanError(() => countInclusiveDays('2026-01-11', '2026-01-05'), 'INVALID_RANGE');
  expectMealPlanError(
    () => countInclusiveDays('2025-01-01', '2026-12-31'),
    'INVALID_RANGE',
  );
});

test('selection covers the plan date range and filters a requested sub-range', () => {
  const full = selectMealPlanEntries(weeklyPlan());
  assert.deepEqual(full.range, { from: '2026-01-05', to: '2026-01-11' });
  assert.equal(full.dates.length, 7);
  assert.equal(full.entries.length, 5);
  assert.equal(full.excludedEntries.length, 0);
  assert.deepEqual(full.coveredDates, [
    '2026-01-05',
    '2026-01-06',
    '2026-01-07',
    '2026-01-09',
    '2026-01-11',
  ]);

  const sub = selectMealPlanEntries(weeklyPlan(), {
    from: '2026-01-06',
    to: '2026-01-08',
  });
  assert.deepEqual(sub.dates, ['2026-01-06', '2026-01-07', '2026-01-08']);
  assert.deepEqual(
    sub.entries.map((entry) => entry.date),
    ['2026-01-06', '2026-01-07'],
  );
  assert.equal(sub.excludedEntries.length, 3);
  assert.deepEqual(sub.coveredDates, ['2026-01-06', '2026-01-07']);

  expectMealPlanError(
    () => selectMealPlanEntries(weeklyPlan(), { from: '2026-01-08', to: '2026-01-06' }),
    'INVALID_RANGE',
  );
});

test('servings are summed per recipe across the selected entries', () => {
  const selection = selectMealPlanEntries(weeklyPlan());
  const aggregated = aggregatePlanRecipeServings(selection.entries);
  assert.deepEqual(aggregated, [
    {
      recipeId: 'r1',
      servings: 16,
      entryCount: 3,
      dates: ['2026-01-05', '2026-01-07', '2026-01-11'],
    },
    {
      recipeId: 'r2',
      servings: 4,
      entryCount: 2,
      dates: ['2026-01-06', '2026-01-09'],
    },
  ]);
});

/* -------------------------------------------------------------------------- */
/* Shopping list generation                                                   */
/* -------------------------------------------------------------------------- */

test('a meal plan generates a date-range shopping list with aggregated duplicate-free lines', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  const plan = weeklyPlan();
  const result = generateMealPlanShoppingList(repo, {
    userId: 'user-1',
    plan,
  });

  // List provenance and range coverage.
  assert.equal(result.list.userId, 'user-1');
  assert.equal(result.list.sourceType, 'meal_plan');
  assert.equal(result.list.title, 'Meal plan: First week of January');
  assert.deepEqual(result.list.sourceRecipeIds, ['r1', 'r2']);
  assert.equal(result.range.from, '2026-01-05');
  assert.equal(result.range.to, '2026-01-11');
  assert.equal(result.range.days, 7);
  assert.equal(result.range.dates.length, 7);
  assert.equal(result.range.dates[0], '2026-01-05');
  assert.equal(result.range.dates[6], '2026-01-11');
  assert.equal(result.entries.included, 5);
  assert.equal(result.entries.excluded, 0);

  // r1 requested 4 + 8 + 4 = 16 servings (4x its base of 4).
  // r2 requested 2 + 2 = 4 servings (2x its base of 2).
  assert.deepEqual(
    result.recipes.map((recipe) => ({
      recipeId: recipe.recipeId,
      servings: recipe.servings,
      entryCount: recipe.entryCount,
    })),
    [
      { recipeId: 'r1', servings: 16, entryCount: 3 },
      { recipeId: 'r2', servings: 4, entryCount: 2 },
    ],
  );

  // Aggregated, duplicate-free lines:
  //   Rice     = r1 200g*4 + r2 100g*2 ("grams" folds into "g") = 1000 g
  //   Tomatoes = r1 2*4 + r2 1*2 = 10 piece
  //   Olive Oil= 2 tbsp*4 = 8 tbsp
  //   Salt     = r1 1 tsp*4 + r2 1 tsp*2 = 6 tsp
  assert.deepEqual(
    result.view.items.map((item) => ({
      name: item.name.toLowerCase(),
      quantity: item.quantity,
      unit: item.unit,
      lineCount: item.lineCount,
    })),
    [
      { name: 'rice', quantity: 1000, unit: 'g', lineCount: 2 },
      { name: 'tomatoes', quantity: 10, unit: 'piece', lineCount: 2 },
      { name: 'olive oil', quantity: 8, unit: 'tbsp', lineCount: 1 },
      { name: 'salt', quantity: 6, unit: 'tsp', lineCount: 2 },
    ],
  );

  // No duplicate line for the same normalised name + canonical unit.
  const keys = result.view.items.map(
    (item) => `${item.normalizedName}|${item.unit.toLowerCase()}`,
  );
  assert.equal(new Set(keys).size, keys.length);

  // Raw stored lines are still present for provenance (4 for r1 + 3 for r2
  // = 7 lines) but the view collapses them into 4 aggregated entries grouped
  // by category.
  const rawLines = repo.listItems('user-1', result.list.id);
  assert.equal(rawLines.length, 7);
  assert.equal(result.view.totals.lines, 7);
  assert.equal(result.view.totals.items, 4);
  assert.deepEqual(
    result.view.groups.map((group) => ({
      category: group.category,
      names: group.items.map((item) => item.normalizedName),
    })),
    [
      { category: 'produce', names: ['tomatoes'] },
      { category: 'pantry', names: ['rice', 'olive oil'] },
      { category: 'spices', names: ['salt'] },
    ],
  );
  // Cross-recipe aggregation tracks both recipe ids on the merged rice line.
  const rice = result.view.items.find((item) => item.normalizedName === 'rice');
  assert.deepEqual([...rice.recipeIds].sort(), ['r1', 'r2']);

  // The list is persisted and readable through the repository.
  const storedView = repo.getListView('user-1', result.list.id);
  assert.deepEqual(storedView.items, result.view.items);
});

test('generation honours an explicit sub-range and excludes meals outside it', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  const result = buildMealPlanShoppingList(repo, {
    userId: 'user-2',
    plan: weeklyPlan(),
    from: '2026-01-06',
    to: '2026-01-08',
    title: 'Midweek shop',
    locale: 'en',
  });

  assert.equal(result.list.title, 'Midweek shop');
  assert.equal(result.list.sourceType, 'meal_plan');
  assert.deepEqual(result.range.dates, ['2026-01-06', '2026-01-07', '2026-01-08']);
  assert.equal(result.range.days, 3);
  assert.equal(result.entries.included, 2);
  assert.equal(result.entries.excluded, 3);
  assert.deepEqual(
    result.recipes.map((recipe) => ({ recipeId: recipe.recipeId, servings: recipe.servings })),
    [
      { recipeId: 'r2', servings: 2 },
      { recipeId: 'r1', servings: 8 },
    ],
  );
  // Only r2 (1x) and r1 (2x) contribute: rice 100 + 400 = 500 g.
  assert.deepEqual(
    result.view.items.map((item) => ({
      name: item.normalizedName,
      quantity: item.quantity,
      unit: item.unit,
    })),
    [
      { name: 'rice', quantity: 500, unit: 'grams' },
      { name: 'tomatoes', quantity: 5, unit: 'piece' },
      { name: 'salt', quantity: 3, unit: 'tsp' },
      { name: 'olive oil', quantity: 4, unit: 'tbsp' },
    ],
  );
  assert.deepEqual(result.list.sourceRecipeIds, ['r2', 'r1']);
});

test('a plan covering no meals in the range yields an empty, valid list', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  const plan = {
    title: 'Light week',
    startDate: '2026-01-05',
    endDate: '2026-01-07',
    entries: [{ date: '2026-01-07', mealType: 'dinner', recipeId: 'r2', servings: 2 }],
  };
  const result = generateMealPlanShoppingList(repo, {
    userId: 'user-3',
    plan,
    from: '2026-01-05',
    to: '2026-01-05',
  });

  assert.equal(result.range.days, 1);
  assert.equal(result.entries.included, 0);
  assert.equal(result.entries.excluded, 1);
  assert.equal(result.view.items.length, 0);
  assert.equal(result.list.status, 'active');
  assert.deepEqual(result.list.sourceRecipeIds, []);
});

test('generation rolls back the list when a planned recipe cannot be resolved', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  const plan = {
    title: 'Missing recipe',
    startDate: '2026-01-05',
    endDate: '2026-01-06',
    entries: [
      { date: '2026-01-05', mealType: 'dinner', recipeId: 'r1', servings: 4 },
      { date: '2026-01-06', mealType: 'dinner', recipeId: 'missing-recipe', servings: 2 },
    ],
  };

  assert.throws(
    () => generateMealPlanShoppingList(repo, { userId: 'user-4', plan }),
    (error) => {
      assert.ok(error instanceof ShoppingError);
      assert.equal(error.code, 'RECIPE_NOT_FOUND');
      return true;
    },
  );

  // Nothing partial is left behind.
  assert.deepEqual(repo.listLists('user-4'), []);
});

test('invalid plan payloads are rejected before any list is written', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  expectMealPlanError(
    () =>
      generateMealPlanShoppingList(repo, {
        userId: 'user-5',
        plan: { ...weeklyPlan(), entries: 'nope' },
      }),
    'INVALID_PLAN',
  );
  expectMealPlanError(
    () =>
      generateMealPlanShoppingList(repo, {
        userId: 'user-5',
        plan: weeklyPlan(),
        from: '2026-01-12',
        to: '2026-01-10',
      }),
    'INVALID_RANGE',
  );
  assert.deepEqual(repo.listLists('user-5'), []);
});

/* -------------------------------------------------------------------------- */
/* HTTP route wiring                                                          */
/* -------------------------------------------------------------------------- */

test('POST /shopping-lists/from-meal-plan generates the list over HTTP', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  const response = handleShoppingRequest(
    {
      method: 'POST',
      path: '/en/shopping-lists/from-meal-plan',
      userId: 'user-6',
      body: {
        plan: weeklyPlan(),
        from: '2026-01-05',
        to: '2026-01-07',
        title: 'Plan shop',
      },
    },
    { repo },
  );
  assert.equal(response.status, 201);
  const payload = JSON.parse(response.body);
  assert.equal(payload.list.sourceType, 'meal_plan');
  assert.equal(payload.list.title, 'Plan shop');
  assert.equal(payload.range.days, 3);
  assert.equal(payload.items.length, 4);
  assert.equal(
    payload.items.find((item) => item.normalizedName === 'rice').quantity,
    700, // r1 Jan 5 (1x = 200g) + r1 Jan 7 (2x = 400g) + r2 Jan 6 (1x = 100g)
  );
});
