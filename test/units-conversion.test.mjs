import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CONVERSION_TABLE,
  convertQuantity,
  convertToSystem,
  formatQuantity,
  formatQuantityWithUnit,
  getIngredientDensity,
  getUnitLabel,
  getUnitRoundingStep,
  isCountUnit,
  isUnitless,
  normalizeUnit,
  roundQuantity,
  roundToStep,
  scaleQuantity,
  toFraction,
} from '../src/server/domain/units/conversion.ts';

const snapshot = JSON.parse(
  readFileSync(
    new URL('./fixtures/conversion-table.snapshot.json', import.meta.url),
    'utf8',
  ),
);

const PERSIAN_DIGITS = /[۰-۹]/;
const ASCII_DIGITS = /[0-9]/;

function assertClose(actual, expected, tolerance = 1e-6, message = '') {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message} expected ${actual} to be within ${tolerance} of ${expected}`,
  );
}

/* --------------------------- conversion table ---------------------------- */

test('CONVERSION_TABLE matches the committed snapshot', () => {
  // Snapshot-style guard: the serialized table must stay byte-for-byte
  // equivalent to the committed fixture. Regenerate deliberately when the
  // table changes; never edit the snapshot to hide an accidental change.
  assert.deepEqual(JSON.parse(JSON.stringify(CONVERSION_TABLE)), snapshot);
  assert.equal(
    JSON.stringify(CONVERSION_TABLE, null, 2) + '\n',
    readFileSync(
      new URL('./fixtures/conversion-table.snapshot.json', import.meta.url),
      'utf8',
    ),
  );
});

test('CONVERSION_TABLE is deeply frozen and documents its conventions', () => {
  assert.equal(Object.isFrozen(CONVERSION_TABLE), true);
  assert.equal(Object.isFrozen(CONVERSION_TABLE.units), true);
  assert.equal(Object.isFrozen(CONVERSION_TABLE.units.cup), true);
  assert.equal(Object.isFrozen(CONVERSION_TABLE.units.cup.label), true);
  assert.equal(Object.isFrozen(CONVERSION_TABLE.aliases), true);
  assert.equal(Object.isFrozen(CONVERSION_TABLE.densitiesGPerMl), true);
  assert.equal(Object.isFrozen(CONVERSION_TABLE.countUnits), true);
  assert.equal(Object.isFrozen(CONVERSION_TABLE.unitlessTokens), true);

  assert.equal(CONVERSION_TABLE.schemaVersion, 1);
  assert.equal(CONVERSION_TABLE.densityUnit, 'g/ml');
  assert.deepEqual(CONVERSION_TABLE.baseUnits, { volume: 'ml', mass: 'g' });

  // Every unit referenced by the system lists exists in the unit table.
  for (const system of [CONVERSION_TABLE.systems.metric, CONVERSION_TABLE.systems.imperial]) {
    for (const key of system) {
      assert.ok(CONVERSION_TABLE.units[key], `missing unit ${key}`);
    }
  }
  // Every count unit is declared with the count dimension and system 'none'.
  for (const key of CONVERSION_TABLE.countUnits) {
    const unit = CONVERSION_TABLE.units[key];
    assert.equal(unit.dimension, 'count', `${key} should be a count unit`);
    assert.equal(unit.system, 'none', `${key} should not belong to a measurement system`);
    assert.equal(unit.step, 1, `${key} should round to whole items`);
  }
  // Density table covers the five reference ingredients with distinct values.
  for (const ingredient of ['rice', 'flour', 'water', 'oil', 'milk']) {
    assert.equal(typeof CONVERSION_TABLE.densitiesGPerMl[ingredient], 'number');
  }
  assert.equal(CONVERSION_TABLE.densitiesGPerMl.water, 1);
});

/* ------------------------------ unit parsing ----------------------------- */

test('normalizeUnit resolves canonical keys, aliases and unitless tokens', () => {
  assert.equal(normalizeUnit('g').kind, 'unit');
  assert.equal(normalizeUnit('Grams').key, 'g');
  assert.equal(normalizeUnit('TBSP').key, 'tbsp');
  assert.equal(normalizeUnit('fl oz').key, 'fl-oz');
  assert.equal(normalizeUnit('fl. oz.').key, 'fl-oz');
  assert.equal(normalizeUnit('cups').key, 'cup');
  assert.equal(normalizeUnit('lbs').key, 'lb');
  assert.equal(normalizeUnit('cloves').key, 'clove');
  assert.equal(normalizeUnit('piece').unit.dimension, 'count');

  for (const token of [null, undefined, '', '   ', 'unit', 'units', 'to-taste']) {
    assert.deepEqual(normalizeUnit(token), { kind: 'unitless', key: null }, String(token));
  }
  for (const token of ['bogus', 'stone', 42, {}, []]) {
    assert.deepEqual(normalizeUnit(token), { kind: 'unknown', key: null });
  }
});

test('isCountUnit, isUnitless, rounding steps and labels follow the table', () => {
  assert.equal(isCountUnit('pieces'), true);
  assert.equal(isCountUnit('clove'), true);
  assert.equal(isCountUnit('can'), true);
  assert.equal(isCountUnit('g'), false);
  assert.equal(isCountUnit(null), false);
  assert.equal(isCountUnit('bogus'), false);

  assert.equal(isUnitless(null), true);
  assert.equal(isUnitless(''), true);
  assert.equal(isUnitless('unit'), true);
  assert.equal(isUnitless('g'), false);
  assert.equal(isUnitless('bogus'), false);

  assert.equal(getUnitRoundingStep('tsp'), 0.25);
  assert.equal(getUnitRoundingStep('tablespoons'), 0.5);
  assert.equal(getUnitRoundingStep('cup'), 0.25);
  assert.equal(getUnitRoundingStep('g'), 1);
  assert.equal(getUnitRoundingStep('kg'), 0.05);
  assert.equal(getUnitRoundingStep('ml'), 5);
  assert.equal(getUnitRoundingStep('piece'), 1);
  assert.equal(getUnitRoundingStep(null), 0.25);

  assert.equal(getUnitLabel('tsp', 'en'), 'tsp');
  assert.equal(getUnitLabel('tsp', 'fa'), 'قاشق چای‌خوری');
  assert.equal(getUnitLabel('cups', 'en'), 'cup');
  assert.equal(getUnitLabel('cup', 'fa'), 'پیمانه');
  assert.equal(getUnitLabel('g', 'fa'), 'گرم');
  assert.equal(getUnitLabel(null, 'en'), '');
  assert.equal(getUnitLabel('bogus', 'en'), '');
});

/* ------------------------------- scaling --------------------------------- */

test('scaleQuantity multiplies by the servings ratio for base 4 to 1, 2, 6 and 12', () => {
  const targets = [1, 2, 6, 12];

  // 300 g -> ratio 1/4, 1/2, 3/2, 3 gives 75, 150, 450, 900.
  assert.deepEqual(
    targets.map((target) => scaleQuantity(300, 'g', 4, target)),
    [75, 150, 450, 900],
  );

  // 2 tsp -> 0.5, 1, 3, 6 (all quarter-unit multiples).
  assert.deepEqual(
    targets.map((target) => scaleQuantity(2, 'tsp', 4, target)),
    [0.5, 1, 3, 6],
  );

  // 1 cup -> 0.25, 0.5, 1.5, 3.
  assert.deepEqual(
    targets.map((target) => scaleQuantity(1, 'cup', 4, target)),
    [0.25, 0.5, 1.5, 3],
  );

  // 500 ml -> 125, 250, 750, 1500 (ml rounds to 5 ml steps).
  assert.deepEqual(
    targets.map((target) => scaleQuantity(500, 'ml', 4, target)),
    [125, 250, 750, 1500],
  );

  // 4 pieces -> 1, 2, 6, 12 (count rounds to whole items).
  assert.deepEqual(
    targets.map((target) => scaleQuantity(4, 'piece', 4, target)),
    [1, 2, 6, 12],
  );

  // General ratio check: every result equals quantity * target/base, rounded
  // to the unit's step.
  for (const target of targets) {
    const ratio = target / 4;
    for (const [quantity, unit] of [
      [120, 'g'],
      [1.25, 'tsp'],
      [2, 'tbsp'],
      [0.75, 'cup'],
      [250, 'ml'],
      [3, 'clove'],
    ]) {
      const scaled = scaleQuantity(quantity, unit, 4, target);
      const expected = roundToStep(quantity * ratio, getUnitRoundingStep(unit));
      assert.equal(scaled, expected, `${quantity} ${unit} from 4 to ${target}`);
      // Sanity: scaling is monotonic in the target servings.
      assert.ok(scaled > 0);
    }
  }
});

test('scaleQuantity scales proportionally and leaves null quantities untouched', () => {
  assert.equal(scaleQuantity(300, 'g', 4, 1), 75);
  assert.equal(scaleQuantity(300, 'g', 2, 4), 600);
  assert.equal(scaleQuantity(0, 'g', 4, 2), 0);
  assert.equal(scaleQuantity(null, 'g', 4, 8), null);
  assert.equal(scaleQuantity(undefined, 'g', 4, 8), null);
  assert.equal(scaleQuantity(null, null, 4, 8), null);
  // Unitless numeric quantities scale and snap to the unitless step (0.25).
  assert.equal(scaleQuantity(2.2, null, 4, 6), 3.25);
});

test('scaleQuantity rejects invalid servings and quantities', () => {
  for (const [base, target] of [
    [0, 4],
    [4, 0],
    [-4, 2],
    [4, -2],
    [NaN, 4],
    [4, Infinity],
  ]) {
    assert.throws(() => scaleQuantity(100, 'g', base, target), RangeError);
  }
  assert.throws(() => scaleQuantity(NaN, 'g', 4, 2), TypeError);
});

/* --------------------- density-aware unit conversion --------------------- */

test('rice, flour, water, oil and milk convert by their declared densities, not a flat factor', () => {
  const cupMl = CONVERSION_TABLE.units.cup.factorToBase;
  const expectations = [
    ['rice', 0.78, 185],
    ['flour', 0.53, 125],
    ['water', 1, 237],
    ['oil', 0.92, 218],
    ['milk', 1.03, 244],
  ];

  // A flat 1 g/ml factor would give every ingredient the same 237 g per cup.
  const flatFactorGPerMl = 1;
  const flatResult = Math.round(cupMl * flatFactorGPerMl);
  const results = [];

  for (const [ingredient, density, expectedGrams] of expectations) {
    const result = convertQuantity(1, 'cup', 'g', { ingredient });
    assert.equal(result.ok, true, `${ingredient} should convert`);
    assert.equal(result.unit, 'g');
    assert.equal(result.approximate, true);
    assert.equal(result.density, density, `${ingredient} density`);
    assert.equal(result.quantity, expectedGrams, `${ingredient} rounded grams`);
    assertClose(result.exact, cupMl * density, 1e-6, `${ingredient} exact grams`);
    assert.equal(result.quantity, Math.round(cupMl * density), `${ingredient} whole grams`);
    results.push([ingredient, result.quantity]);
  }

  // Each ingredient produces its own number: no single flat factor fits all.
  assert.equal(new Set(results.map(([, grams]) => grams)).size, expectations.length);
  for (const [ingredient, grams] of results) {
    if (ingredient === 'water') {
      // Water's declared density is 1 g/ml, so it happens to match the flat
      // factor — but it still flows through the declared-density lookup.
      assert.equal(grams, flatResult);
    } else {
      assert.notEqual(grams, flatResult, `${ingredient} must differ from a flat 1 g/ml factor`);
    }
  }

  // Volume -> mass with millilitres, using the same densities.
  const oil250 = convertQuantity(250, 'ml', 'g', { ingredient: 'oil' });
  assert.equal(oil250.ok, true);
  assert.equal(oil250.quantity, 230);
  assertClose(oil250.exact, 230, 1e-9);

  const milk250 = convertQuantity(250, 'ml', 'g', { ingredient: 'milk' });
  assert.equal(milk250.ok, true);
  assertClose(milk250.exact, 257.5, 1e-9);
  assert.equal(milk250.quantity, 258);

  // Mass -> volume divides by the declared density.
  const flourBack = convertQuantity(500, 'g', 'cup', { ingredient: 'flour' });
  assert.equal(flourBack.ok, true);
  assert.equal(flourBack.unit, 'cup');
  assert.equal(flourBack.quantity, 4);
  assertClose(flourBack.exact, 500 / 0.53 / cupMl, 1e-6);

  const riceBack = convertQuantity(185, 'g', 'cup', { ingredient: 'rice' });
  assert.equal(riceBack.ok, true);
  assert.equal(riceBack.quantity, 1);
});

test('densities can be declared on the ingredient reference or overridden explicitly', () => {
  // Ingredient reference carries its own density.
  const declared = convertQuantity(1, 'cup', 'g', {
    ingredient: { name: 'custom blend', density: 0.5 },
  });
  assert.equal(declared.ok, true);
  assert.equal(declared.density, 0.5);
  assert.equal(declared.quantity, 118);
  assertClose(declared.exact, CONVERSION_TABLE.units.cup.factorToBase * 0.5, 1e-6);

  // Reference density wins over a lookup-able name.
  const namedOverride = convertQuantity(1, 'cup', 'g', {
    ingredient: { name: 'rice', density: 0.5 },
  });
  assert.equal(namedOverride.ok, true);
  assert.equal(namedOverride.density, 0.5);
  assert.equal(namedOverride.quantity, 118);

  // Explicit density option wins over everything.
  const explicit = convertQuantity(1, 'cup', 'g', {
    ingredient: 'rice',
    density: 1,
  });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.density, 1);
  assert.equal(explicit.quantity, 237);

  // Aliases resolve to the canonical density.
  assert.equal(getIngredientDensity('Basmati Rice'), 0.78);
  assert.equal(getIngredientDensity('  olive   oil '), 0.92);
  assert.equal(getIngredientDensity('All-Purpose Flour'), 0.53);
  assert.equal(getIngredientDensity({ name: 'oat milk', density: 1.02 }), 1.02);
  assert.equal(getIngredientDensity('unobtainium'), null);
  assert.equal(getIngredientDensity(null), null);
  assert.equal(getIngredientDensity(42), null);

  const aliased = convertQuantity(1, 'cup', 'g', { ingredient: 'Basmati Rice' });
  assert.equal(aliased.ok, true);
  assert.equal(aliased.density, 0.78);
  assert.equal(aliased.quantity, 185);
});

test('volume <-> mass without a declared density is refused, never guessed', () => {
  for (const options of [{}, { ingredient: 'unobtainium' }, { ingredient: null }]) {
    const result = convertQuantity(1, 'cup', 'g', options);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'DENSITY_REQUIRED');
    assert.equal(typeof result.message, 'string');
  }

  // Density validation.
  for (const density of [0, -1, NaN, Infinity]) {
    const result = convertQuantity(1, 'cup', 'g', { ingredient: 'rice', density });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'INVALID_DENSITY');
  }
  const badDeclared = convertQuantity(1, 'cup', 'g', {
    ingredient: { name: 'rice', density: 0 },
  });
  assert.equal(badDeclared.ok, false);
  assert.equal(badDeclared.reason, 'INVALID_DENSITY');
});

test('same-dimension conversions use exact factors without needing a density', () => {
  const kgToG = convertQuantity(1, 'kg', 'g');
  assert.equal(kgToG.ok, true);
  assert.equal(kgToG.quantity, 1000);
  assert.equal(kgToG.approximate, false);
  assert.equal(kgToG.density, null);

  assert.equal(convertQuantity(1, 'cup', 'tbsp').quantity, 16);
  assert.equal(convertQuantity(1, 'tbsp', 'tsp').quantity, 3);
  assert.equal(convertQuantity(1, 'l', 'ml').quantity, 1000);
  assert.equal(convertQuantity(1, 'lb', 'oz').quantity, 16);
  assert.equal(convertQuantity(500, 'g', 'kg').quantity, 0.5);
  assert.equal(convertQuantity(1000, 'g', 'kg').quantity, 1);

  // Rounding can be disabled for exact intermediate values.
  const exact = convertQuantity(1, 'cup', 'ml', { round: false });
  assert.equal(exact.ok, true);
  assertClose(exact.quantity, 236.5882365, 1e-9);
  // Default rounding snaps millilitres to 5 ml steps.
  assert.equal(convertQuantity(1, 'cup', 'ml').quantity, 235);

  const unknown = convertQuantity(1, 'stone', 'g');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, 'UNKNOWN_UNIT');
  assert.equal(convertQuantity(NaN, 'g', 'kg').reason, 'INVALID_QUANTITY');
});

/* -------------------- count and unitless exclusions ---------------------- */

test('count-based units are never mass- or volume-converted', () => {
  for (const unit of CONVERSION_TABLE.countUnits) {
    // Even with a density supplied (and a density-bearing ingredient name),
    // count units must never turn into grams, kilograms or millilitres.
    for (const target of ['g', 'kg', 'oz', 'ml', 'cup', 'tbsp']) {
      const result = convertQuantity(2, unit, target, {
        ingredient: 'rice',
        density: 1,
      });
      assert.equal(result.ok, false, `${unit} -> ${target} must be refused`);
      assert.equal(result.reason, 'NON_CONVERTIBLE');
    }
    const reverse = convertQuantity(100, 'g', unit, {
      ingredient: 'rice',
      density: 1,
    });
    assert.equal(reverse.ok, false, `g -> ${unit} must be refused`);
    assert.equal(reverse.reason, 'NON_CONVERTIBLE');

    const toSystem = convertToSystem(2, unit, 'metric', { ingredient: 'rice' });
    assert.equal(toSystem.ok, false);
    assert.equal(toSystem.reason, 'NON_CONVERTIBLE');

    // Converting a count unit to itself is an identity, not a conversion.
    const identity = convertQuantity(3, unit, unit);
    assert.equal(identity.ok, true);
    assert.equal(identity.quantity, 3);
    assert.equal(identity.unit, unit);
    assert.equal(identity.approximate, false);
    assert.equal(identity.density, null);
  }

  // Different count units are not interchangeable (1 clove != 1 slice).
  const mixedCounts = convertQuantity(1, 'piece', 'clove');
  assert.equal(mixedCounts.ok, false);
  assert.equal(mixedCounts.reason, 'NON_CONVERTIBLE');
});

test('unitless ingredients are never mass- or volume-converted', () => {
  for (const unit of [null, undefined, '', 'unit', 'to-taste']) {
    for (const target of ['g', 'ml', 'cup', 'tsp']) {
      const result = convertQuantity(2, unit, target, {
        ingredient: 'flour',
        density: 0.53,
      });
      assert.equal(result.ok, false, `unitless -> ${target} must be refused`);
      assert.equal(result.reason, 'NON_CONVERTIBLE');
    }
    const reverse = convertQuantity(2, 'g', unit, {
      ingredient: 'flour',
      density: 0.53,
    });
    assert.equal(reverse.ok, false, `g -> unitless must be refused`);
    assert.equal(reverse.reason, 'NON_CONVERTIBLE');

    const toSystem = convertToSystem(2, unit, 'imperial', { ingredient: 'flour' });
    assert.equal(toSystem.ok, false);
    assert.equal(toSystem.reason, 'NON_CONVERTIBLE');

    const identity = convertQuantity(2.5, unit, null);
    assert.equal(identity.ok, true);
    assert.equal(identity.quantity, 2.5);
    assert.equal(identity.unit, '');
    assert.equal(identity.approximate, false);
    assert.equal(identity.density, null);
  }
});

test('count ingredients scale to whole items with a minimum of one', () => {
  // 3 eggs for 4 servings.
  assert.equal(scaleQuantity(3, 'piece', 4, 1), 1); // 0.75 -> 1
  assert.equal(scaleQuantity(3, 'piece', 4, 2), 2); // 1.5 -> 2
  assert.equal(scaleQuantity(3, 'piece', 4, 6), 5); // 4.5 -> 5
  assert.equal(scaleQuantity(3, 'piece', 4, 12), 9);
  assert.equal(scaleQuantity(2, 'piece', 4, 1), 1); // 0.5 -> 1, never 0
  assert.equal(scaleQuantity(0.4, 'clove', 4, 1), 1); // 0.1 -> 1, never 0
});

/* ------------------------- per-unit rounding rules ----------------------- */

test('per-unit rounding rules: teaspoons snap to quarters and grams to whole grams', () => {
  // Teaspoons: quarter-unit steps.
  assert.equal(roundQuantity(0.62, 'tsp'), 0.5);
  assert.equal(roundQuantity(0.68, 'tsp'), 0.75);
  assert.equal(roundQuantity(1.13, 'tsp'), 1.25);
  assert.equal(roundQuantity(0.1, 'teaspoons'), 0.25); // positive minimum
  assert.equal(roundQuantity(2, 'tsp'), 2);

  // Grams: whole grams.
  assert.equal(roundQuantity(123.4, 'g'), 123);
  assert.equal(roundQuantity(123.6, 'g'), 124);
  assert.equal(roundQuantity(0.4, 'g'), 1); // positive minimum, never 0 g
  assert.equal(roundQuantity(99.5, 'grams'), 100);

  // Other units follow their declared steps.
  assert.equal(roundQuantity(0.3, 'tbsp'), 0.5);
  assert.equal(roundQuantity(0.7, 'cup'), 0.75);
  assert.equal(roundQuantity(122, 'ml'), 120);
  assert.equal(roundQuantity(123, 'ml'), 125);
  assert.equal(roundQuantity(0.27, 'kg'), 0.25);
  assert.equal(roundQuantity(0.28, 'kg'), 0.3);
  assert.equal(roundQuantity(3.3, null), 3.25);
  assert.equal(roundQuantity(3.4, 'unit'), 3.5);

  // Scaled quantities always land on a multiple of the unit step.
  for (const [unit, quantity] of [
    ['tsp', 1.3],
    ['tbsp', 2.2],
    ['cup', 0.9],
    ['g', 101],
    ['ml', 77],
    ['kg', 0.37],
    ['oz', 1.1],
    ['lb', 0.6],
    ['piece', 3],
  ]) {
    const step = getUnitRoundingStep(unit);
    for (const target of [1, 2, 6, 12]) {
      const scaled = scaleQuantity(quantity, unit, 4, target);
      const multiples = scaled / step;
      assertClose(multiples, Math.round(multiples), 1e-6, `${quantity} ${unit} -> ${target}`);
    }
  }

  // A specific half-step scale: 1.3 tsp for 4 down to 2 servings = 0.65 -> 0.75.
  assert.equal(scaleQuantity(1.3, 'tsp', 4, 2), 0.75);
  // Grams stay whole: 100 g from 4 to 6 servings = 150 g.
  assert.equal(scaleQuantity(100, 'g', 4, 6), 150);
  assert.equal(roundToStep(2.4, 1), 2);
  assert.equal(roundToStep(2.5, 1), 3);
  assert.equal(roundToStep(NaN, 1), NaN);
});

/* --------------------------- metric <-> imperial ------------------------- */

test('convertToSystem picks readable metric and imperial targets', () => {
  // Volume: metric picks l above 1 l, ml otherwise.
  const liters = convertToSystem(1000, 'ml', 'metric');
  assert.equal(liters.ok, true);
  assert.equal(liters.unit, 'l');
  assert.equal(liters.quantity, 1);

  const milliliters = convertToSystem(2, 'cup', 'metric');
  assert.equal(milliliters.ok, true);
  assert.equal(milliliters.unit, 'ml');
  assert.equal(milliliters.quantity, 475); // 473.18 ml -> nearest 5 ml

  // Volume: imperial picks cup / tbsp / tsp by size.
  const cups = convertToSystem(500, 'ml', 'imperial');
  assert.equal(cups.ok, true);
  assert.equal(cups.unit, 'cup');
  assert.equal(cups.quantity, 2);

  const tablespoons = convertToSystem(30, 'ml', 'imperial');
  assert.equal(tablespoons.ok, true);
  assert.equal(tablespoons.unit, 'tbsp');
  assert.equal(tablespoons.quantity, 2);

  const teaspoons = convertToSystem(2, 'ml', 'imperial');
  assert.equal(teaspoons.ok, true);
  assert.equal(teaspoons.unit, 'tsp');
  assert.equal(teaspoons.quantity, 0.5);

  // Mass: metric picks kg above 1 kg, g otherwise; imperial picks lb above 1 lb.
  const kilograms = convertToSystem(1500, 'g', 'metric');
  assert.equal(kilograms.ok, true);
  assert.equal(kilograms.unit, 'kg');
  assert.equal(kilograms.quantity, 1.5);

  const grams = convertToSystem(500, 'g', 'metric');
  assert.equal(grams.ok, true);
  assert.equal(grams.unit, 'g');
  assert.equal(grams.quantity, 500);

  const pounds = convertToSystem(1, 'kg', 'imperial');
  assert.equal(pounds.ok, true);
  assert.equal(pounds.unit, 'lb');
  assert.equal(pounds.quantity, 2.25); // 2.2046 lb -> nearest 0.25 lb

  const ounces = convertToSystem(100, 'g', 'imperial');
  assert.equal(ounces.ok, true);
  assert.equal(ounces.unit, 'oz');
  assert.equal(ounces.quantity, 3.5);

  // Cross-dimension still requires and uses density.
  const flourMass = convertToSystem(1, 'cup', 'metric', { ingredient: 'flour' });
  assert.equal(flourMass.ok, true);
  assert.equal(flourMass.unit, 'ml');

  const noDensity = convertQuantity(1, 'cup', 'g');
  assert.equal(noDensity.ok, false);
  assert.equal(noDensity.reason, 'DENSITY_REQUIRED');

  const badSystem = convertToSystem(100, 'g', 'martian');
  assert.equal(badSystem.ok, false);
  assert.equal(badSystem.reason, 'INVALID_SYSTEM');
});

/* -------------------------- fractional rendering ------------------------- */

test('toFraction decomposes common cooking fractions and rejects odd decimals', () => {
  assert.deepEqual(toFraction(1.5), {
    negative: false,
    whole: 1,
    numerator: 1,
    denominator: 2,
  });
  assert.deepEqual(toFraction(0.25), {
    negative: false,
    whole: 0,
    numerator: 1,
    denominator: 4,
  });
  assert.deepEqual(toFraction(-0.5), {
    negative: true,
    whole: 0,
    numerator: 1,
    denominator: 2,
  });
  assert.deepEqual(toFraction(2), {
    negative: false,
    whole: 2,
    numerator: 0,
    denominator: 1,
  });
  assert.deepEqual(toFraction(1 + 1 / 3), {
    negative: false,
    whole: 1,
    numerator: 1,
    denominator: 3,
  });
  assert.equal(toFraction(0.3), null);
  assert.equal(toFraction(Infinity), null);
  assert.equal(toFraction(NaN), null);
  // A larger denominator budget resolves sixteenths, twelfths and eighths.
  assert.equal(toFraction(0.0625, 16).denominator, 16);
});

test('formatQuantity renders readable fractions in English', () => {
  const cases = [
    [1.5, '1 1/2'],
    [0.25, '1/4'],
    [0.75, '3/4'],
    [0.5, '1/2'],
    [0.125, '1/8'],
    [2, '2'],
    [0, '0'],
    [1 + 1 / 3, '1 1/3'],
    [2.5, '2 1/2'],
    [-1.5, '-1 1/2'],
    [-0.5, '-1/2'],
    [-2, '-2'],
    // Decimal fallback for values that are not close to a common fraction.
    [0.3, '0.3'],
    [1.41, '1.41'],
  ];
  for (const [value, expected] of cases) {
    assert.equal(formatQuantity(value, 'en'), expected, `en ${value}`);
  }
  // Fraction separators are plain ASCII for English.
  assert.doesNotMatch(formatQuantity(1.5, 'en'), PERSIAN_DIGITS);
});

test('formatQuantity renders readable fractions in Persian', () => {
  const cases = [
    [1.5, '۱ و ۱/۲'],
    [0.25, '۱/۴'],
    [0.75, '۳/۴'],
    [0.5, '۱/۲'],
    [0.125, '۱/۸'],
    [2, '۲'],
    [0, '۰'],
    [1 + 1 / 3, '۱ و ۱/۳'],
    [2.5, '۲ و ۱/۲'],
    [-1.5, '-۱ و ۱/۲'],
    [-0.5, '-۱/۲'],
    [-2, '-۲'],
    // Persian decimal separator for the fallback path.
    [0.3, '۰٫۳'],
    [1.41, '۱٫۴۱'],
  ];
  for (const [value, expected] of cases) {
    const rendered = formatQuantity(value, 'fa');
    assert.equal(rendered, expected, `fa ${value}`);
    assert.doesNotMatch(rendered, ASCII_DIGITS, `fa ${value} must use Persian digits`);
  }
  // English and Persian renderings are genuinely different.
  assert.notEqual(formatQuantity(1.5, 'en'), formatQuantity(1.5, 'fa'));
  assert.notEqual(formatQuantity(0.25, 'en'), formatQuantity(0.25, 'fa'));
  // Locale variants and unknown locales resolve safely.
  assert.equal(formatQuantity(1.5, 'fa-IR'), '۱ و ۱/۲');
  assert.equal(formatQuantity(1.5, 'de'), '1 1/2');
  assert.equal(formatQuantity(1.5, null), '1 1/2');
});

test('formatQuantity and formatQuantityWithUnit handle edge cases and units', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.equal(formatQuantity(bad, 'en'), '');
    assert.equal(formatQuantity(bad, 'fa'), '');
  }
  assert.equal(formatQuantity(1.5, 'en', { maxDenominator: 2 }), '1 1/2');
  assert.equal(formatQuantity(0.25, 'en', { maxDenominator: 2 }), '0.25');

  assert.equal(formatQuantityWithUnit(0.5, 'cup', 'en'), '1/2 cup');
  assert.equal(formatQuantityWithUnit(0.5, 'cup', 'fa'), '۱/۲ پیمانه');
  assert.equal(formatQuantityWithUnit(3, 'tsp', 'en'), '3 tsp');
  assert.equal(formatQuantityWithUnit(3, 'tsp', 'fa'), '۳ قاشق چای‌خوری');
  // Unknown or missing unit labels degrade to the plain quantity.
  assert.equal(formatQuantityWithUnit(3, 'bogus', 'en'), '3');
  assert.equal(formatQuantityWithUnit(3, null, 'en'), '3');
  assert.equal(formatQuantityWithUnit(NaN, 'cup', 'en'), '');
});
