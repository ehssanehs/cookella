/**
 * Tests for the recipe IngredientList composite.
 *
 * Covers:
 *  - the pure state reducer: serving-size changes, boundary clamping, unit
 *    system toggles and per-line displayed quantities,
 *  - unit toggling recomputes every mass/volume line and leaves count-based
 *    and unitless lines untouched,
 *  - fraction rendering and localized unit labels in English and Persian,
 *  - rendered-output accessibility: each ingredient line exposes an
 *    accessible label and an always-numeric `data-quantity` attribute,
 *  - displayed strings come from the bilingual dictionary for both locales,
 *  - a source scan proving the component and its pure modules perform no
 *    database access.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MAX_SERVINGS,
  MIN_SERVINGS,
  canDecreaseServings,
  canIncreaseServings,
  createIngredientListState,
  detectMeasurementSystem,
  ingredientListReducer,
  normalizeServings,
  selectIngredientLines,
} from '../src/server/domain/recipes/ingredient-list.ts';
import {
  INGREDIENT_LIST_DICTIONARY,
  INGREDIENT_LIST_MESSAGE_KEYS,
  formatIngredientListMessage,
  getIngredientListStrings,
} from '../src/server/domain/recipes/ingredient-list-strings.ts';
import {
  escapeIngredientListHtml,
  renderIngredientListView,
} from '../src/server/domain/recipes/ingredient-list-render.ts';
import { getUnitLabel } from '../src/server/domain/units/conversion.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '..');

const RECIPE = Object.freeze({
  baseServings: 4,
  locale: 'en',
  unitSystem: 'metric',
  ingredients: Object.freeze([
    { id: 'flour', name: 'all-purpose flour', quantity: 1, unit: 'cup', density: 0.53 },
    { id: 'rice', name: 'basmati rice', quantity: 300, unit: 'g', density: 0.78 },
    { id: 'milk', name: 'milk', quantity: 500, unit: 'ml' },
    { id: 'oil', name: 'olive oil', quantity: 2, unit: 'tbsp' },
    { id: 'garlic', name: 'garlic', quantity: 3, unit: 'clove' },
    { id: 'onion', name: 'onion', quantity: 2, unit: 'piece' },
    {
      id: 'saffron',
      name: 'saffron',
      quantity: 1,
      unit: 'pinch',
      optional: true,
      note: 'for garnish',
    },
    { id: 'salt', name: 'salt', quantity: null, unit: null },
  ]),
});

const FA_RECIPE = Object.freeze({
  baseServings: 4,
  locale: 'fa',
  unitSystem: 'metric',
  ingredients: Object.freeze([
    { id: 'milk', name: 'شیر', quantity: 500, unit: 'ml' },
    { id: 'garlic', name: 'سیر', quantity: 3, unit: 'clove' },
    { id: 'onion', name: 'پیاز', quantity: 2, unit: 'piece' },
    {
      id: 'saffron',
      name: 'زعفران',
      quantity: 1,
      unit: 'pinch',
      optional: true,
      note: 'برای تزئین',
    },
    { id: 'salt', name: 'نمک', quantity: null, unit: null },
  ]),
});

const NUMERIC_PATTERN = /^-?\d+(?:\.\d+)?$/;

function lineById(state, id) {
  const line = state.lines.find((candidate) => candidate.id === id);
  assert.ok(line, `missing line ${id}`);
  return line;
}

function displayed(state, id) {
  const line = lineById(state, id);
  return {
    quantity: line.quantity,
    unit: line.unit,
    unitLabel: line.unitLabel,
    displayQuantity: line.displayQuantity,
    displayQuantityWithUnit: line.displayQuantityWithUnit,
    quantityAttribute: line.quantityAttribute,
  };
}

/* ------------------------- state creation and defaults ------------------- */

test('createIngredientListState derives metric lines from recipe data without mutating input', () => {
  const before = JSON.stringify(RECIPE);
  const state = createIngredientListState(RECIPE);

  assert.equal(JSON.stringify(RECIPE), before, 'input recipe must not be mutated');
  assert.equal(state.baseServings, 4);
  assert.equal(state.servings, 4);
  assert.equal(state.unitSystem, 'metric');
  assert.equal(state.locale, 'en');
  assert.equal(state.direction, 'ltr');
  assert.equal(state.lines.length, RECIPE.ingredients.length);
  assert.equal(Object.isFrozen(state), true);
  assert.equal(Object.isFrozen(state.lines), true);
  assert.equal(Object.isFrozen(state.lines[0]), true);
  assert.equal(selectIngredientLines(state), state.lines);

  assert.deepEqual(displayed(state, 'flour'), {
    quantity: 235,
    unit: 'ml',
    unitLabel: 'ml',
    displayQuantity: '235',
    displayQuantityWithUnit: '235 ml',
    quantityAttribute: '235',
  });
  assert.deepEqual(displayed(state, 'rice'), {
    quantity: 300,
    unit: 'g',
    unitLabel: 'g',
    displayQuantity: '300',
    displayQuantityWithUnit: '300 g',
    quantityAttribute: '300',
  });
  assert.equal(lineById(state, 'milk').displayQuantityWithUnit, '500 ml');
  assert.equal(lineById(state, 'oil').displayQuantityWithUnit, '30 ml');
  assert.equal(lineById(state, 'garlic').displayQuantityWithUnit, '3 clove');
  assert.equal(lineById(state, 'onion').displayQuantityWithUnit, '2 piece');
  assert.equal(lineById(state, 'saffron').displayQuantityWithUnit, '1 pinch');
});

test('count lines are flagged count-based and unitless lines are unmeasured', () => {
  const state = createIngredientListState(RECIPE);
  for (const id of ['garlic', 'onion', 'saffron']) {
    const line = lineById(state, id);
    assert.equal(line.countBased, true, id);
    assert.equal(line.convertible, false, id);
    assert.equal(line.unmeasured, false, id);
  }
  for (const id of ['flour', 'rice', 'milk', 'oil']) {
    const line = lineById(state, id);
    assert.equal(line.convertible, true, id);
    assert.equal(line.countBased, false, id);
    assert.equal(line.approximate, false, id);
  }
  const salt = lineById(state, 'salt');
  assert.equal(salt.quantity, null);
  assert.equal(salt.scaledQuantity, null);
  assert.equal(salt.unmeasured, true);
  assert.equal(salt.convertible, false);
  assert.equal(salt.displayQuantity, '');
  assert.equal(salt.displayQuantityWithUnit, '');
  assert.equal(salt.quantityAttribute, '0');
  assert.equal(salt.accessibleLabel, 'salt: to taste');

  // Every line exposes a clean numeric ASCII quantity attribute.
  for (const line of state.lines) {
    assert.match(line.quantityAttribute, NUMERIC_PATTERN, line.id);
    assert.ok(Number.isFinite(Number(line.quantityAttribute)), line.id);
    assert.notEqual(line.accessibleLabel.trim(), '', line.id);
  }
});

test('initial measurement system defaults to the first measured unit and can be overridden', () => {
  // RECIPE's first measured unit is a cup (imperial), so the default follows it.
  assert.equal(detectMeasurementSystem(RECIPE.ingredients), 'imperial');
  assert.equal(
    detectMeasurementSystem([
      { id: 'a', name: 'rice', quantity: 300, unit: 'g' },
      { id: 'b', name: 'flour', quantity: 1, unit: 'cup' },
    ]),
    'metric',
  );
  assert.equal(
    detectMeasurementSystem([
      { id: 'a', name: 'eggs', quantity: 2, unit: 'piece' },
    ]),
    'metric',
  );

  const detected = createIngredientListState({ ...RECIPE, unitSystem: undefined });
  assert.equal(detected.unitSystem, 'imperial');

  const metricRecipe = {
    ...RECIPE,
    ingredients: [{ id: 'rice', name: 'rice', quantity: 300, unit: 'g' }],
  };
  assert.equal(createIngredientListState(metricRecipe).unitSystem, 'metric');
  assert.equal(
    createIngredientListState({ ...metricRecipe, unitSystem: 'imperial' }).unitSystem,
    'imperial',
  );
});

/* ------------------------- reducer: servings stepper --------------------- */

test('reducer servings changes rescale every line and apply per-unit rounding', () => {
  const initial = createIngredientListState(RECIPE);

  // Stepper down from 4 to 2 (two decrements).
  let halved = ingredientListReducer(initial, { type: 'DECREMENT_SERVINGS' });
  assert.equal(halved.servings, 3);
  halved = ingredientListReducer(halved, { type: 'DECREMENT_SERVINGS' });
  assert.equal(halved.servings, 2);
  assert.equal(halved.baseServings, 4);

  assert.equal(lineById(halved, 'flour').displayQuantityWithUnit, '120 ml');
  assert.equal(lineById(halved, 'flour').quantityAttribute, '120');
  assert.equal(lineById(halved, 'rice').displayQuantityWithUnit, '150 g');
  assert.equal(lineById(halved, 'milk').displayQuantityWithUnit, '250 ml');
  assert.equal(lineById(halved, 'oil').displayQuantityWithUnit, '15 ml');
  // Count units scale to whole items: 3 cloves * 0.5 = 1.5 -> 2.
  assert.equal(lineById(halved, 'garlic').displayQuantityWithUnit, '2 clove');
  assert.equal(lineById(halved, 'onion').displayQuantityWithUnit, '1 piece');
  // "to taste" stays unmeasured.
  assert.equal(lineById(halved, 'salt').unmeasured, true);
  assert.equal(lineById(halved, 'salt').quantity, null);

  // Direct SET_SERVINGS to 8 (double).
  const doubled = ingredientListReducer(initial, { type: 'SET_SERVINGS', servings: 8 });
  assert.equal(doubled.servings, 8);
  assert.equal(lineById(doubled, 'flour').displayQuantityWithUnit, '475 ml');
  assert.equal(lineById(doubled, 'rice').displayQuantityWithUnit, '600 g');
  // 1000 ml crosses into litres under the metric chooser.
  assert.equal(lineById(doubled, 'milk').displayQuantityWithUnit, '1 l');
  assert.equal(lineById(doubled, 'oil').displayQuantityWithUnit, '60 ml');
  assert.equal(lineById(doubled, 'garlic').displayQuantityWithUnit, '6 clove');
  assert.equal(lineById(doubled, 'onion').displayQuantityWithUnit, '4 piece');
  assert.equal(lineById(doubled, 'saffron').displayQuantityWithUnit, '2 pinch');

  // INCREMENT_SERVINGS from 4 to 5 scales by 1.25.
  const incremented = ingredientListReducer(initial, { type: 'INCREMENT_SERVINGS' });
  assert.equal(incremented.servings, 5);
  assert.equal(lineById(incremented, 'rice').displayQuantityWithUnit, '375 g');
  assert.equal(lineById(incremented, 'milk').displayQuantityWithUnit, '625 ml');
  assert.equal(lineById(incremented, 'garlic').displayQuantityWithUnit, '4 clove');
});

test('servings are clamped to the stepper bounds and invalid actions are no-ops', () => {
  const initial = createIngredientListState(RECIPE);

  assert.equal(normalizeServings(0, 4), MIN_SERVINGS);
  assert.equal(normalizeServings(-5, 4), MIN_SERVINGS);
  assert.equal(normalizeServings(1000, 4), MAX_SERVINGS);
  assert.equal(normalizeServings(3.6, 4), 4);
  assert.equal(normalizeServings(NaN, 4), 4);
  assert.equal(normalizeServings('4', 4), 4);

  // SET_SERVINGS below the minimum clamps to 1.
  const low = ingredientListReducer(initial, { type: 'SET_SERVINGS', servings: 0 });
  assert.equal(low.servings, MIN_SERVINGS);
  assert.equal(canDecreaseServings(low), false);
  assert.equal(canIncreaseServings(low), true);
  assert.equal(ingredientListReducer(low, { type: 'DECREMENT_SERVINGS' }), low);
  // 3 cloves at 4 base scaled to 1 -> 0.75 rounds to 1, never 0.
  assert.equal(lineById(low, 'garlic').displayQuantityWithUnit, '1 clove');

  // SET_SERVINGS above the maximum clamps to 99.
  const high = ingredientListReducer(initial, { type: 'SET_SERVINGS', servings: 500 });
  assert.equal(high.servings, MAX_SERVINGS);
  assert.equal(canIncreaseServings(high), false);
  assert.equal(ingredientListReducer(high, { type: 'INCREMENT_SERVINGS' }), high);

  // No-op transitions return the exact previous state reference.
  assert.equal(
    ingredientListReducer(initial, { type: 'SET_SERVINGS', servings: 4 }),
    initial,
  );
  assert.equal(
    ingredientListReducer(initial, { type: 'SET_SERVINGS', servings: NaN }),
    initial,
  );
  assert.equal(
    ingredientListReducer(initial, { type: 'SET_UNIT_SYSTEM', unitSystem: 'metric' }),
    initial,
  );
  assert.equal(
    ingredientListReducer(initial, { type: 'SET_UNIT_SYSTEM', unitSystem: 'martian' }),
    initial,
  );
  assert.equal(ingredientListReducer(initial, { type: 'UNKNOWN' }), initial);
  assert.equal(
    ingredientListReducer(initial, { type: 'SET_LOCALE', locale: 'en' }),
    initial,
  );
});

/* --------------------- reducer: unit system toggle ----------------------- */

test('toggling to imperial recomputes every convertible line with expected quantities', () => {
  const metric = createIngredientListState(RECIPE);
  const imperial = ingredientListReducer(metric, { type: 'TOGGLE_UNIT_SYSTEM' });

  assert.equal(imperial.unitSystem, 'imperial');
  assert.equal(imperial.servings, 4);
  assert.equal(imperial.baseServings, 4);

  assert.deepEqual(displayed(imperial, 'flour'), {
    quantity: 1,
    unit: 'cup',
    unitLabel: 'cup',
    displayQuantity: '1',
    displayQuantityWithUnit: '1 cup',
    quantityAttribute: '1',
  });
  assert.deepEqual(displayed(imperial, 'rice'), {
    quantity: 10.5,
    unit: 'oz',
    unitLabel: 'oz',
    displayQuantity: '10 1/2',
    displayQuantityWithUnit: '10 1/2 oz',
    quantityAttribute: '10.5',
  });
  assert.equal(lineById(imperial, 'milk').displayQuantityWithUnit, '2 cup');
  assert.equal(lineById(imperial, 'oil').displayQuantityWithUnit, '2 tbsp');

  // Toggle back restores the original metric display exactly.
  const back = ingredientListReducer(imperial, { type: 'TOGGLE_UNIT_SYSTEM' });
  assert.equal(back.unitSystem, 'metric');
  assert.deepEqual(back.lines, metric.lines);

  // SET_UNIT_SYSTEM is equivalent to toggling when the target differs.
  const viaSet = ingredientListReducer(metric, {
    type: 'SET_UNIT_SYSTEM',
    unitSystem: 'imperial',
  });
  assert.deepEqual(viaSet.lines, imperial.lines);
});

test('switching unit system recomputes all convertible lines and leaves count-based lines unchanged', () => {
  const metric = createIngredientListState(RECIPE);
  const imperial = ingredientListReducer(metric, { type: 'TOGGLE_UNIT_SYSTEM' });

  const convertibleIds = [];
  const frozenIds = [];
  for (const before of metric.lines) {
    const after = lineById(imperial, before.id);
    const snapshotBefore = {
      quantity: before.quantity,
      scaledQuantity: before.scaledQuantity,
      unit: before.unit,
      unitLabel: before.unitLabel,
      displayQuantity: before.displayQuantity,
      displayQuantityWithUnit: before.displayQuantityWithUnit,
      quantityAttribute: before.quantityAttribute,
      accessibleLabel: before.accessibleLabel,
    };
    const snapshotAfter = {
      quantity: after.quantity,
      scaledQuantity: after.scaledQuantity,
      unit: after.unit,
      unitLabel: after.unitLabel,
      displayQuantity: after.displayQuantity,
      displayQuantityWithUnit: after.displayQuantityWithUnit,
      quantityAttribute: after.quantityAttribute,
      accessibleLabel: after.accessibleLabel,
    };

    if (before.convertible) {
      convertibleIds.push(before.id);
      assert.equal(after.convertible, true, before.id);
      // The displayed quantity or unit must be recomputed for the new system.
      assert.ok(
        snapshotBefore.displayQuantityWithUnit !== snapshotAfter.displayQuantityWithUnit ||
          snapshotBefore.unit !== snapshotAfter.unit,
        `${before.id} should be recomputed for imperial`,
      );
      assert.ok(
        after.unitLabel === getUnitLabel(after.unit, 'en'),
        `${before.id} keeps a localized conversion-table label`,
      );
    } else {
      frozenIds.push(before.id);
      // Count-based and unitless lines are identical across systems, while
      // the scaled quantity itself is still servings-scaled.
      assert.deepEqual(snapshotAfter, snapshotBefore, `${before.id} must not change`);
      assert.equal(after.convertible, false, before.id);
    }
  }

  assert.deepEqual(convertibleIds, ['flour', 'rice', 'milk', 'oil']);
  assert.deepEqual(frozenIds, ['garlic', 'onion', 'saffron', 'salt']);
  // Frozen lines still carry their scaled quantities.
  for (const id of ['garlic', 'onion', 'saffron']) {
    const line = lineById(imperial, id);
    assert.equal(line.countBased, true, id);
    assert.equal(line.quantity, lineById(metric, id).quantity, id);
  }
});

test('unit toggle after a serving change composes scaling and conversion', () => {
  const metric = createIngredientListState(RECIPE);
  const scaled = ingredientListReducer(metric, { type: 'SET_SERVINGS', servings: 2 });
  const scaledImperial = ingredientListReducer(scaled, { type: 'TOGGLE_UNIT_SYSTEM' });

  assert.equal(scaledImperial.servings, 2);
  assert.deepEqual(displayed(scaledImperial, 'flour'), {
    quantity: 0.5,
    unit: 'cup',
    unitLabel: 'cup',
    displayQuantity: '1/2',
    displayQuantityWithUnit: '1/2 cup',
    quantityAttribute: '0.5',
  });
  assert.equal(lineById(scaledImperial, 'rice').displayQuantity, '5 1/4');
  assert.equal(lineById(scaledImperial, 'rice').displayQuantityWithUnit, '5 1/4 oz');
  assert.equal(lineById(scaledImperial, 'milk').displayQuantityWithUnit, '1 cup');
  assert.equal(lineById(scaledImperial, 'oil').displayQuantityWithUnit, '1 tbsp');
  // Count lines remain system-independent after scaling.
  assert.equal(lineById(scaledImperial, 'garlic').displayQuantityWithUnit, '2 clove');
  assert.equal(lineById(scaledImperial, 'onion').displayQuantityWithUnit, '1 piece');
});

/* --------------------------- fraction rendering -------------------------- */

test('fraction rendering shows cooking fractions for scaled and converted quantities', () => {
  const flourOnly = createIngredientListState({
    baseServings: 4,
    locale: 'en',
    unitSystem: 'imperial',
    ingredients: [
      { id: 'flour', name: 'flour', quantity: 3, unit: 'cup' },
      { id: 'yeast', name: 'yeast', quantity: 1, unit: 'tsp' },
      { id: 'salt', name: 'salt', quantity: 0.5, unit: 'tsp' },
    ],
  });
  // 3 cups at base 4 -> 1.5 cups at 2 servings.
  const halved = ingredientListReducer(flourOnly, { type: 'SET_SERVINGS', servings: 2 });
  assert.equal(lineById(halved, 'flour').displayQuantity, '1 1/2');
  assert.equal(lineById(halved, 'flour').displayQuantityWithUnit, '1 1/2 cup');
  assert.equal(lineById(halved, 'flour').quantityAttribute, '1.5');
  // 0.5 tsp -> 0.25 tsp -> "1/4".
  assert.equal(lineById(halved, 'salt').displayQuantity, '1/4');
  assert.equal(lineById(halved, 'salt').displayQuantityWithUnit, '1/4 tsp');
  assert.equal(lineById(halved, 'salt').quantityAttribute, '0.25');
  // 1 tsp at half becomes 0.5 -> "1/2".
  assert.equal(lineById(halved, 'yeast').displayQuantity, '1/2');

  // Persian locale renders Persian digits and the Persian fraction separator.
  const persian = createIngredientListState({ ...FA_RECIPE, unitSystem: 'imperial' });
  assert.equal(lineById(persian, 'milk').displayQuantity, '۲');
  assert.equal(lineById(persian, 'milk').displayQuantityWithUnit, '۲ پیمانه');
  assert.equal(lineById(persian, 'garlic').displayQuantity, '۳');
  assert.equal(lineById(persian, 'garlic').unitLabel, 'حبه');
  assert.equal(lineById(persian, 'onion').unitLabel, 'عدد');
  // data attribute stays canonical ASCII numeric regardless of locale.
  assert.equal(lineById(persian, 'milk').quantityAttribute, '2');
});

test('locale switching relocalizes lines through SET_LOCALE without rescaling', () => {
  const english = createIngredientListState(RECIPE);
  const persian = ingredientListReducer(english, { type: 'SET_LOCALE', locale: 'fa' });

  assert.equal(persian.locale, 'fa');
  assert.equal(persian.direction, 'rtl');
  assert.equal(persian.servings, english.servings);
  assert.equal(lineById(persian, 'milk').displayQuantity, '۵۰۰');
  assert.equal(lineById(persian, 'milk').unitLabel, 'میلی‌لیتر');
  assert.equal(lineById(persian, 'milk').quantity, 500);
  assert.equal(lineById(persian, 'salt').accessibleLabel, 'salt: به دلخواه');
  // Unknown locales fall back to English text and digits.
  const fallback = ingredientListReducer(english, { type: 'SET_LOCALE', locale: 'de' });
  assert.equal(fallback.locale, 'en');
  assert.equal(fallback.direction, 'ltr');
});

/* ------------------------------ dictionary ------------------------------- */

test('both locales define every dictionary key with non-empty strings', () => {
  for (const locale of ['en', 'fa']) {
    const strings = INGREDIENT_LIST_DICTIONARY[locale];
    assert.ok(strings, `missing dictionary ${locale}`);
    for (const key of INGREDIENT_LIST_MESSAGE_KEYS) {
      assert.equal(typeof strings[key], 'string', `${locale}.${key}`);
      assert.ok(strings[key].trim().length > 0, `${locale}.${key} must not be empty`);
    }
    assert.equal(Object.isFrozen(strings), true);
  }
  // UI chrome is genuinely translated, while placeholder templates may share
  // punctuation across locales.
  for (const key of ['heading', 'servingsLabel', 'servingsValue', 'toTaste', 'optional']) {
    assert.notEqual(
      INGREDIENT_LIST_DICTIONARY.en[key],
      INGREDIENT_LIST_DICTIONARY.fa[key],
      `${key} should be translated`,
    );
  }
  assert.equal(getIngredientListStrings('fa-IR'), INGREDIENT_LIST_DICTIONARY.fa);
  assert.equal(getIngredientListStrings('unknown'), INGREDIENT_LIST_DICTIONARY.en);
  assert.equal(
    formatIngredientListMessage('{name}: {quantity}', { name: 'salt', quantity: 'to taste' }),
    'salt: to taste',
  );
  assert.equal(formatIngredientListMessage('{missing}', {}), '{missing}');
});

test('rendered output in both locales uses dictionary strings', () => {
  for (const [locale, recipe] of [
    ['en', RECIPE],
    ['fa', FA_RECIPE],
  ]) {
    const strings = getIngredientListStrings(locale);
    const state = createIngredientListState(recipe);
    const html = renderIngredientListView(state);

    assert.ok(html.includes(strings.heading), `${locale} heading`);
    assert.ok(html.includes(strings.controlsLabel), `${locale} controlsLabel`);
    assert.ok(html.includes(strings.servingsLabel), `${locale} servingsLabel`);
    assert.ok(html.includes(strings.decreaseServings), `${locale} decreaseServings`);
    assert.ok(html.includes(strings.increaseServings), `${locale} increaseServings`);
    assert.ok(html.includes(strings.unitSystemLabel), `${locale} unitSystemLabel`);
    assert.ok(html.includes(strings.unitSystemMetric), `${locale} metric text`);
    assert.ok(html.includes(strings.unitSystemImperial), `${locale} imperial text`);
    assert.ok(html.includes(strings.unitSystemMetricLabel), `${locale} metric label`);
    assert.ok(html.includes(strings.unitSystemImperialLabel), `${locale} imperial label`);
    assert.ok(html.includes(strings.listLabel), `${locale} listLabel`);
    assert.ok(html.includes(strings.optional), `${locale} optional`);
    assert.ok(html.includes(strings.toTaste), `${locale} toTaste`);

    const expectedServings = formatIngredientListMessage(strings.servingsValue, {
      count: locale === 'fa' ? '۴' : '4',
    });
    assert.ok(html.includes(`>${expectedServings}</output>`), `${locale} servings value`);

    const buttons = parseButtons(html);
    const byAction = (action) => buttons.find((button) => button.attrs['data-action'] === action);
    assert.equal(decode(byAction('decrease-servings').attrs['aria-label']), strings.decreaseServings);
    assert.equal(decode(byAction('increase-servings').attrs['aria-label']), strings.increaseServings);

    const items = parseItems(html);
    assert.equal(items.length, recipe.ingredients.length);
    for (const item of items) {
      const label = decode(item.attrs['aria-label'] ?? '');
      assert.ok(label.trim().length > 0);
      const ingredient = recipe.ingredients.find((entry) => entry.id === item.attrs['data-ingredient-id']);
      assert.ok(ingredient, 'line must reference a known ingredient');
      assert.ok(label.startsWith(`${ingredient.name}: `), `${locale} ${ingredient.id} label`);
    }

    const salt = items.find((item) => item.attrs['data-ingredient-id'] === 'salt');
    assert.equal(
      decode(salt.attrs['aria-label']),
      formatIngredientListMessage(strings.ingredientLineLabel, {
        name: recipe.ingredients.find((entry) => entry.id === 'salt').name,
        quantity: strings.toTaste,
      }),
    );

    const saffron = items.find((item) => item.attrs['data-ingredient-id'] === 'saffron');
    const saffronLabel = decode(saffron.attrs['aria-label']);
    if (locale === 'en') {
      assert.equal(
        saffronLabel,
        formatIngredientListMessage(strings.ingredientLineLabel, {
          name: 'saffron',
          quantity: formatIngredientListMessage(strings.ingredientLineNoteLabel, {
            label: formatIngredientListMessage(strings.ingredientLineOptionalLabel, {
              label: '1 pinch',
              optional: strings.optional,
            }),
            note: 'for garnish',
          }),
        }),
      );
      assert.equal(saffronLabel, 'saffron: 1 pinch (optional) (for garnish)');
    } else {
      assert.ok(saffronLabel.startsWith('زعفران: '), 'Persian accessible label starts with the ingredient name');
      assert.ok(saffronLabel.includes(strings.optional));
      assert.ok(saffronLabel.includes('برای تزئین'));
    }
  }
});

test('rendered Persian locale is right-to-left and uses localized unit labels', () => {
  const state = createIngredientListState(FA_RECIPE);
  const html = renderIngredientListView(state);

  assert.match(html, /<section[^>]*dir="rtl"[^>]*lang="fa"/);
  assert.match(html, /data-locale="fa"/);
  assert.ok(html.includes('aria-label="مواد اولیه دستور پخت"'));
  assert.ok(html.includes('data-action="decrease-servings" aria-label="کاهش تعداد نفرات"'));
  assert.ok(html.includes('aria-label="افزایش تعداد نفرات"'));

  const items = parseItems(html);
  const milk = items.find((item) => item.attrs['data-ingredient-id'] === 'milk');
  assert.equal(decode(milk.attrs['aria-label']), 'شیر: ۵۰۰ میلی‌لیتر');
  assert.equal(milk.attrs['data-quantity'], '500');
  assert.equal(milk.attrs['data-unit'], 'ml');
  assert.ok(milk.body.includes('میلی‌لیتر'));
  assert.ok(milk.body.includes('۵۰۰'));

  const onion = items.find((item) => item.attrs['data-ingredient-id'] === 'onion');
  assert.equal(decode(onion.attrs['aria-label']), 'پیاز: ۲ عدد');

  // No ASCII digits leak into the visible localized quantity text.
  assert.ok(!milk.body.includes('500'));
  assert.ok(!onion.body.includes('>2<'));
});

/* ------------------------- rendered output: a11y -------------------------- */

function parseAttrs(source) {
  const attrs = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:\s*=\s*"([^"]*)")?/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    attrs[match[1].toLowerCase()] = match[2] === undefined ? '' : match[2];
  }
  return attrs;
}

function parseButtons(html) {
  const buttons = [];
  const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    const attrs = parseAttrs(match[1]);
    const text = match[2].replace(/<[^>]*>/g, '').trim();
    buttons.push({ attrs, text, raw: match[0] });
  }
  return buttons;
}

function parseItems(html) {
  const items = [];
  const re = /<li\b([^>]*)>([\s\S]*?)<\/li>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    items.push({ attrs: parseAttrs(match[1]), body: match[2], raw: match[0] });
  }
  return items;
}

function decode(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

test('rendered output: every ingredient line exposes an accessible label and numeric quantity attribute', () => {
  const state = createIngredientListState(RECIPE);
  const html = renderIngredientListView(state);
  const items = parseItems(html);

  assert.equal(items.length, RECIPE.ingredients.length);
  for (const item of items) {
    const id = item.attrs['data-ingredient-id'];
    assert.ok(id, 'line must identify its ingredient');
    assert.ok(
      (item.attrs['aria-label'] ?? '').trim().length > 0,
      `${id} must expose an accessible label`,
    );
    assert.ok(
      Object.prototype.hasOwnProperty.call(item.attrs, 'data-quantity'),
      `${id} must expose data-quantity`,
    );
    assert.match(item.attrs['data-quantity'], NUMERIC_PATTERN, `${id} numeric quantity`);
    assert.equal(Number.isFinite(Number(item.attrs['data-quantity'])), true, id);
    assert.ok(item.attrs['data-unit'] !== undefined, `${id} must expose data-unit`);

    const line = lineById(state, id);
    assert.equal(Number(item.attrs['data-quantity']), line.quantity ?? 0, id);
    assert.equal(decode(item.attrs['aria-label']), line.accessibleLabel, id);
    assert.equal(item.attrs['data-convertible'], line.convertible ? 'true' : 'false');
    assert.equal(item.attrs['data-count-based'], line.countBased ? 'true' : 'false');
    assert.equal(item.attrs['data-unmeasured'], line.unmeasured ? 'true' : 'false');
  }

  // After scaling, attributes and labels are recomputed in the rendered output.
  const scaled = ingredientListReducer(state, { type: 'SET_SERVINGS', servings: 2 });
  const scaledItems = parseItems(renderIngredientListView(scaled));
  const garlic = scaledItems.find((item) => item.attrs['data-ingredient-id'] === 'garlic');
  assert.equal(garlic.attrs['data-quantity'], '2');
  assert.equal(decode(garlic.attrs['aria-label']), 'garlic: 2 clove');
  const flour = scaledItems.find((item) => item.attrs['data-ingredient-id'] === 'flour');
  assert.equal(flour.attrs['data-quantity'], '120');
  assert.equal(decode(flour.attrs['aria-label']), 'all-purpose flour: 120 ml');
});

test('rendered output: controls are labelled native buttons with disabled and pressed states', () => {
  const initial = createIngredientListState(RECIPE);
  let html = renderIngredientListView(initial);
  let buttons = parseButtons(html);
  assert.equal(buttons.length, 4);

  for (const button of buttons) {
    assert.equal(button.attrs.type, 'button');
    const accessibleName = button.attrs['aria-label'] || button.text;
    assert.ok(accessibleName && accessibleName.trim().length > 0, button.raw);
  }

  const find = (list, action, system) =>
    list.find(
      (button) =>
        button.attrs['data-action'] === action &&
        (system === undefined || button.attrs['data-unit-system'] === system),
    );

  let decrease = find(buttons, 'decrease-servings');
  let increase = find(buttons, 'increase-servings');
  let metric = find(buttons, 'set-unit-system', 'metric');
  let imperial = find(buttons, 'set-unit-system', 'imperial');
  assert.equal(decrease.attrs.disabled, undefined);
  assert.equal(increase.attrs.disabled, undefined);
  assert.equal(metric.attrs['aria-pressed'], 'true');
  assert.equal(imperial.attrs['aria-pressed'], 'false');
  assert.match(html, /data-unit-system="metric"/);
  assert.match(html, /data-servings="4"/);

  // At the lower bound the decrease button is disabled; at the upper bound the
  // increase button is disabled.
  html = renderIngredientListView(ingredientListReducer(initial, { type: 'SET_SERVINGS', servings: 1 }));
  buttons = parseButtons(html);
  decrease = find(buttons, 'decrease-servings');
  increase = find(buttons, 'increase-servings');
  assert.equal(decrease.attrs.disabled, '');
  assert.equal(decrease.attrs['aria-disabled'], 'true');
  assert.equal(increase.attrs.disabled, undefined);

  html = renderIngredientListView(ingredientListReducer(initial, { type: 'SET_SERVINGS', servings: MAX_SERVINGS }));
  buttons = parseButtons(html);
  increase = find(buttons, 'increase-servings');
  assert.equal(increase.attrs.disabled, '');
  assert.equal(increase.attrs['aria-disabled'], 'true');

  // Toggling updates aria-pressed and the root data attribute.
  html = renderIngredientListView(ingredientListReducer(initial, { type: 'TOGGLE_UNIT_SYSTEM' }));
  buttons = parseButtons(html);
  metric = find(buttons, 'set-unit-system', 'metric');
  imperial = find(buttons, 'set-unit-system', 'imperial');
  assert.equal(metric.attrs['aria-pressed'], 'false');
  assert.equal(imperial.attrs['aria-pressed'], 'true');
  assert.match(html, /data-unit-system="imperial"/);
});

test('rendered output escapes untrusted ingredient text and handles empty recipes', () => {
  const hostile = createIngredientListState({
    baseServings: 2,
    locale: 'en',
    unitSystem: 'metric',
    ingredients: [
      {
        id: 'x"><script>alert(1)</script>',
        name: '<script>alert("x")</script>',
        quantity: 1,
        unit: 'cup',
        note: 'a & b "c" <d>',
      },
    ],
  });
  const html = renderIngredientListView(hostile);
  assert.ok(!html.includes('<script>alert'));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('a &amp; b &quot;c&quot; &lt;d&gt;'));
  const item = parseItems(html)[0];
  assert.ok(decode(item.attrs['aria-label']).includes('<script>alert("x")</script>'));
  assert.equal(
    escapeIngredientListHtml('a & b "c" <d>'),
    'a &amp; b &quot;c&quot; &lt;d&gt;',
  );

  const empty = createIngredientListState({
    baseServings: 2,
    locale: 'fa',
    ingredients: [],
  });
  const emptyHtml = renderIngredientListView(empty);
  assert.equal(parseItems(emptyHtml).length, 0);
  assert.ok(emptyHtml.includes(getIngredientListStrings('fa').noIngredients));
  assert.ok(!emptyHtml.includes('<ul'));
  assert.equal(parseButtons(emptyHtml).length, 4);
  assert.match(emptyHtml, /dir="rtl" lang="fa"/);
});

/* ---------------------- source scan: no database access ------------------ */

const COMPONENT_FILE = path.join(ROOT, 'src', 'components', 'recipes', 'IngredientList.tsx');
const DOMAIN_FILES = [
  path.join(ROOT, 'src', 'server', 'domain', 'recipes', 'ingredient-list.ts'),
  path.join(ROOT, 'src', 'server', 'domain', 'recipes', 'ingredient-list-strings.ts'),
  path.join(ROOT, 'src', 'server', 'domain', 'recipes', 'ingredient-list-render.ts'),
];

const FORBIDDEN_DB_PATTERNS = [
  { pattern: /node:sqlite/, label: 'node:sqlite import' },
  { pattern: /\bDatabaseSync\b/, label: 'DatabaseSync usage' },
  { pattern: /\bopenTempDb\b/, label: 'database connection helper' },
  { pattern: /\b(?:getDb|openDb|openDatabase)\b/, label: 'database opener' },
  {
    pattern: /from\s+['"][^'"]*(?:repositories|\/db\/|database|sqlite)[^'"]*['"]/,
    label: 'database/repository import',
  },
  { pattern: /import\s*\(\s*['"][^'"]*(?:sqlite|database)[^'"]*['"]\s*\)/, label: 'dynamic database import' },
  { pattern: /\.prepare\s*\(/, label: 'SQL statement preparation' },
  {
    pattern: /\b(?:SELECT\s+[\w*]|INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+\w+\s+SET)\b/,
    label: 'raw SQL statement',
  },
  { pattern: /node:fs|from\s+['"]fs['"]/, label: 'filesystem access' },
  { pattern: /\bfetch\s*\(|XMLHttpRequest/, label: 'network access' },
];

test('the IngredientList component and its pure modules perform no direct database access', () => {
  const files = [COMPONENT_FILE, ...DOMAIN_FILES];
  for (const file of files) {
    assert.ok(existsSync(file), `expected source file ${path.relative(ROOT, file)}`);
  }
  assert.ok(files.length >= 4);

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const relative = path.relative(ROOT, file);
    for (const { pattern, label } of FORBIDDEN_DB_PATTERNS) {
      assert.ok(
        !pattern.test(source),
        `${relative} must not contain ${label} (${pattern})`,
      );
    }
  }

  // The component is a client composite wired to the pure reducer/dictionary.
  const component = readFileSync(COMPONENT_FILE, 'utf8');
  assert.match(component, /^'use client';/);
  assert.match(component, /ingredientListReducer/);
  assert.match(component, /createIngredientListState/);
  assert.match(component, /getIngredientListStrings/);
  assert.match(component, /useReducer/);
  assert.match(component, /aria-label=\{line\.accessibleLabel\}/);
  assert.match(component, /data-quantity=\{line\.quantityAttribute\}/);
  assert.match(component, /type="button"/);
  assert.match(component, /aria-pressed=\{metricActive\}/);
  assert.ok(!/dangerouslySetInnerHTML/.test(component));

  // Pure state module depends on the conversion module and dictionary only.
  const domain = readFileSync(DOMAIN_FILES[0], 'utf8');
  assert.match(domain, /from '\.\.\/units\/conversion\.ts'/);
  assert.match(domain, /from '\.\/ingredient-list-strings\.ts'/);
  assert.ok(!/server\/repositories/.test(domain));
  assert.ok(!/server\/db/.test(domain));
});
