/**
 * Units, serving-size scaling, density-aware conversion and fractional
 * rendering for Cookella recipes.
 *
 * This module is pure and dependency-free. Every constant that drives the
 * behaviour lives in `CONVERSION_TABLE` so that recipe scaling, shopping-list
 * aggregation and the UI all read the same source of truth.
 *
 * Design rules:
 *  - Servings scale linearly, then each unit applies its own rounding step
 *    (for example teaspoons snap to quarter units and grams to whole grams).
 *  - Volume <-> mass conversion requires a density in g/ml. Densities are
 *    declared per ingredient (rice, flour, water, oil, milk, ...) because a
 *    flat 1 g/ml volume-to-weight factor is wrong for most ingredients.
 *  - Count units (`piece`, `clove`, `slice`, ...) and unitless ingredients are
 *    never converted to or from mass/volume, even when a density is supplied.
 *  - Human-readable output renders common cooking fractions and localizes
 *    digits and separators for English (`en`) and Persian (`fa`).
 */

/** Locale codes supported by the fraction renderer. */
export type LocaleCode = 'en' | 'fa';

/** Physical dimensions understood by the conversion table. */
export type Dimension = 'volume' | 'mass' | 'count' | 'unitless';

/** Measurement system a unit belongs to. */
export type UnitSystem = 'metric' | 'imperial' | 'none';

/** Canonical unit keys. Aliases (plurals, abbreviations, ...) resolve to these. */
export type UnitKey =
  | 'ml'
  | 'l'
  | 'mg'
  | 'g'
  | 'kg'
  | 'tsp'
  | 'tbsp'
  | 'fl-oz'
  | 'cup'
  | 'pint'
  | 'quart'
  | 'gallon'
  | 'oz'
  | 'lb'
  | 'piece'
  | 'clove'
  | 'slice'
  | 'whole'
  | 'item'
  | 'stalk'
  | 'sprig'
  | 'leaf'
  | 'bunch'
  | 'can'
  | 'jar'
  | 'packet'
  | 'pinch'
  | 'dash';

/** One row of the unit table. */
export interface UnitDefinition {
  readonly dimension: Dimension;
  readonly system: UnitSystem;
  /** Multiplier to the dimension base unit: millilitres for volume, grams for mass, 1 for count. */
  readonly factorToBase: number;
  /** Rounding increment applied when a quantity is scaled or converted into this unit. */
  readonly step: number;
  /** Short display label shown beside a quantity. */
  readonly label: Readonly<Record<LocaleCode, string>>;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/**
 * Documented conversion table — the single source of truth for units,
 * aliases, per-unit rounding, count/unitless exclusions and ingredient
 * densities. Frozen at runtime and pinned by a snapshot test; change this
 * table deliberately, never per call site.
 *
 * Conventions:
 *  - `factorToBase` is relative to millilitres (volume) or grams (mass).
 *  - `step` is the rounding increment for scaled/converted quantities.
 *  - `densitiesGPerMl` is grams per millilitre (water = 1.00 g/ml).
 *  - `step` for unitless quantities lives in `rounding.unitlessStep`.
 */
export const CONVERSION_TABLE = deepFreeze({
  schemaVersion: 1,
  baseUnits: { volume: 'ml', mass: 'g' },
  rounding: {
    unitlessStep: 0.25,
    defaultStep: 0.25,
    precisionDigits: 6,
    minimumPositiveStep: true,
  },
  systems: {
    metric: ['mg', 'g', 'kg', 'ml', 'l'],
    imperial: [
      'oz',
      'lb',
      'tsp',
      'tbsp',
      'fl-oz',
      'cup',
      'pint',
      'quart',
      'gallon',
    ],
  },
  units: {
    ml: {
      dimension: 'volume',
      system: 'metric',
      factorToBase: 1,
      step: 5,
      label: { en: 'ml', fa: 'میلی‌لیتر' },
    },
    l: {
      dimension: 'volume',
      system: 'metric',
      factorToBase: 1000,
      step: 0.05,
      label: { en: 'l', fa: 'لیتر' },
    },
    mg: {
      dimension: 'mass',
      system: 'metric',
      factorToBase: 0.001,
      step: 1,
      label: { en: 'mg', fa: 'میلی‌گرم' },
    },
    g: {
      dimension: 'mass',
      system: 'metric',
      factorToBase: 1,
      step: 1,
      label: { en: 'g', fa: 'گرم' },
    },
    kg: {
      dimension: 'mass',
      system: 'metric',
      factorToBase: 1000,
      step: 0.05,
      label: { en: 'kg', fa: 'کیلوگرم' },
    },
    tsp: {
      dimension: 'volume',
      system: 'imperial',
      factorToBase: 4.92892159375,
      step: 0.25,
      label: { en: 'tsp', fa: 'قاشق چای‌خوری' },
    },
    tbsp: {
      dimension: 'volume',
      system: 'imperial',
      factorToBase: 14.78676478125,
      step: 0.5,
      label: { en: 'tbsp', fa: 'قاشق غذاخوری' },
    },
    'fl-oz': {
      dimension: 'volume',
      system: 'imperial',
      factorToBase: 29.5735295625,
      step: 0.25,
      label: { en: 'fl oz', fa: 'اونس مایع' },
    },
    cup: {
      dimension: 'volume',
      system: 'imperial',
      factorToBase: 236.5882365,
      step: 0.25,
      label: { en: 'cup', fa: 'پیمانه' },
    },
    pint: {
      dimension: 'volume',
      system: 'imperial',
      factorToBase: 473.176473,
      step: 0.25,
      label: { en: 'pint', fa: 'پاینت' },
    },
    quart: {
      dimension: 'volume',
      system: 'imperial',
      factorToBase: 946.352946,
      step: 0.25,
      label: { en: 'quart', fa: 'کوارت' },
    },
    gallon: {
      dimension: 'volume',
      system: 'imperial',
      factorToBase: 3785.411784,
      step: 0.25,
      label: { en: 'gallon', fa: 'گالن' },
    },
    oz: {
      dimension: 'mass',
      system: 'imperial',
      factorToBase: 28.349523125,
      step: 0.25,
      label: { en: 'oz', fa: 'اونس' },
    },
    lb: {
      dimension: 'mass',
      system: 'imperial',
      factorToBase: 453.59237,
      step: 0.25,
      label: { en: 'lb', fa: 'پوند' },
    },
    piece: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'piece', fa: 'عدد' },
    },
    clove: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'clove', fa: 'حبه' },
    },
    slice: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'slice', fa: 'برش' },
    },
    whole: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'whole', fa: 'عدد کامل' },
    },
    item: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'item', fa: 'مورد' },
    },
    stalk: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'stalk', fa: 'ساقه' },
    },
    sprig: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'sprig', fa: 'شاخه' },
    },
    leaf: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'leaf', fa: 'برگ' },
    },
    bunch: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'bunch', fa: 'دسته' },
    },
    can: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'can', fa: 'قوطی' },
    },
    jar: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'jar', fa: 'شیشه' },
    },
    packet: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'packet', fa: 'بسته' },
    },
    pinch: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'pinch', fa: 'سرگوشه' },
    },
    dash: {
      dimension: 'count',
      system: 'none',
      factorToBase: 1,
      step: 1,
      label: { en: 'dash', fa: 'کمی' },
    },
  },
  aliases: {
    milliliter: 'ml',
    milliliters: 'ml',
    millilitre: 'ml',
    millilitres: 'ml',
    liter: 'l',
    liters: 'l',
    litre: 'l',
    litres: 'l',
    milligram: 'mg',
    milligrams: 'mg',
    milligramme: 'mg',
    gram: 'g',
    grams: 'g',
    gramme: 'g',
    grammes: 'g',
    kilogram: 'kg',
    kilograms: 'kg',
    kilogramme: 'kg',
    teaspoon: 'tsp',
    teaspoons: 'tsp',
    tablespoon: 'tbsp',
    tablespoons: 'tbsp',
    tbs: 'tbsp',
    'fl oz': 'fl-oz',
    floz: 'fl-oz',
    'fluid ounce': 'fl-oz',
    'fluid ounces': 'fl-oz',
    cups: 'cup',
    pints: 'pint',
    pt: 'pint',
    quarts: 'quart',
    qt: 'quart',
    gallons: 'gallon',
    gal: 'gallon',
    ounce: 'oz',
    ounces: 'oz',
    pound: 'lb',
    pounds: 'lb',
    lbs: 'lb',
    pieces: 'piece',
    pc: 'piece',
    pcs: 'piece',
    cloves: 'clove',
    slices: 'slice',
    items: 'item',
    stalks: 'stalk',
    sprigs: 'sprig',
    leaves: 'leaf',
    bunches: 'bunch',
    cans: 'can',
    jars: 'jar',
    packets: 'packet',
    pkg: 'packet',
    pinches: 'pinch',
    dashes: 'dash',
  },
  countUnits: [
    'piece',
    'clove',
    'slice',
    'whole',
    'item',
    'stalk',
    'sprig',
    'leaf',
    'bunch',
    'can',
    'jar',
    'packet',
    'pinch',
    'dash',
  ],
  unitlessTokens: ['', 'unit', 'units', 'to-taste'],
  densityUnit: 'g/ml',
  densitiesGPerMl: {
    water: 1,
    milk: 1.03,
    oil: 0.92,
    flour: 0.53,
    rice: 0.78,
    sugar: 0.85,
    butter: 0.911,
    honey: 1.42,
    salt: 1.2,
  },
  densityAliases: {
    'all-purpose flour': 'flour',
    'all purpose flour': 'flour',
    'plain flour': 'flour',
    'olive oil': 'oil',
    'vegetable oil': 'oil',
    'sunflower oil': 'oil',
    'canola oil': 'oil',
    'whole milk': 'milk',
    'skim milk': 'milk',
    'basmati rice': 'rice',
    'white rice': 'rice',
    'jasmine rice': 'rice',
    'long grain rice': 'rice',
    'granulated sugar': 'sugar',
    'white sugar': 'sugar',
    'unsalted butter': 'butter',
    'sea salt': 'salt',
    'table salt': 'salt',
  },
});

type UnitTable = Readonly<Record<UnitKey, UnitDefinition>>;

const UNITS: UnitTable = CONVERSION_TABLE.units as unknown as UnitTable;
const ALIASES: Readonly<Record<string, UnitKey>> =
  CONVERSION_TABLE.aliases as unknown as Readonly<Record<string, UnitKey>>;
const DENSITIES: Readonly<Record<string, number>> =
  CONVERSION_TABLE.densitiesGPerMl as unknown as Readonly<Record<string, number>>;
const DENSITY_ALIASES: Readonly<Record<string, string>> =
  CONVERSION_TABLE.densityAliases as unknown as Readonly<Record<string, string>>;

/** Result of normalizing an untrusted unit token. */
export type NormalizedUnit =
  | { readonly kind: 'unit'; readonly key: UnitKey; readonly unit: UnitDefinition }
  | { readonly kind: 'unitless'; readonly key: null }
  | { readonly kind: 'unknown'; readonly key: null };

function normalizeTokenText(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/\s+/g, ' ');
}

/**
 * Resolves a unit token (canonical key, alias, plural or abbreviation) to a
 * canonical unit. `null`/`undefined` and explicit unitless tokens resolve to
 * `{ kind: 'unitless' }`; unrecognized tokens resolve to `{ kind: 'unknown' }`
 * instead of throwing.
 */
export function normalizeUnit(unit: unknown): NormalizedUnit {
  if (unit === null || unit === undefined) return { kind: 'unitless', key: null };
  if (typeof unit !== 'string') return { kind: 'unknown', key: null };

  const token = normalizeTokenText(unit);
  if ((CONVERSION_TABLE.unitlessTokens as readonly string[]).includes(token)) {
    return { kind: 'unitless', key: null };
  }

  const direct = UNITS[token as UnitKey];
  if (direct !== undefined) return { kind: 'unit', key: token as UnitKey, unit: direct };

  const aliased = ALIASES[token];
  if (aliased !== undefined) {
    return { kind: 'unit', key: aliased, unit: UNITS[aliased] };
  }

  return { kind: 'unknown', key: null };
}

/** True when the unit is a count-based unit such as `piece`, `clove` or `can`. */
export function isCountUnit(unit: unknown): boolean {
  const normalized = normalizeUnit(unit);
  return normalized.kind === 'unit' && normalized.unit.dimension === 'count';
}

/** True when the unit is missing or an explicit unitless token. */
export function isUnitless(unit: unknown): boolean {
  return normalizeUnit(unit).kind === 'unitless';
}

/** Returns the rounding step for a unit (or the unitless/default step). */
export function getUnitRoundingStep(unit: unknown): number {
  const normalized = normalizeUnit(unit);
  if (normalized.kind === 'unit') return normalized.unit.step;
  if (normalized.kind === 'unitless') return CONVERSION_TABLE.rounding.unitlessStep;
  return CONVERSION_TABLE.rounding.defaultStep;
}

/** Returns the localized short label for a unit, or `''` when unknown/unitless. */
export function getUnitLabel(unit: unknown, locale: string = 'en'): string {
  const normalized = normalizeUnit(unit);
  if (normalized.kind !== 'unit') return '';
  return normalized.unit.label[resolveFormatLocale(locale)];
}

function cleanFloat(value: number): number {
  if (!Number.isFinite(value)) return value;
  const digits = CONVERSION_TABLE.rounding.precisionDigits;
  const cleaned = Number(value.toFixed(digits));
  return Object.is(cleaned, -0) ? 0 : cleaned;
}

/**
 * Rounds `value` to the nearest multiple of `step`.
 *
 * Positive values that would round to zero are lifted to one `step` so a
 * scaled ingredient never disappears (`minimumPositiveStep` in the table).
 * Floating-point noise is absorbed before rounding, so 257.49999999999994
 * behaves like 257.5.
 */
export function roundToStep(value: number, step: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(step) || step <= 0) return value;
  const quotient = value / step;
  const adjusted = quotient + (quotient >= 0 ? 1e-9 : -1e-9);
  let rounded = cleanFloat(Math.round(adjusted) * step);
  if (
    CONVERSION_TABLE.rounding.minimumPositiveStep &&
    value > 0 &&
    rounded === 0
  ) {
    rounded = cleanFloat(step);
  }
  return rounded;
}

/** Applies the per-unit rounding rule declared in `CONVERSION_TABLE`. */
export function roundQuantity(quantity: number, unit: unknown): number {
  if (typeof quantity !== 'number' || !Number.isFinite(quantity)) return quantity;
  return roundToStep(quantity, getUnitRoundingStep(unit));
}

function assertPositiveServings(value: number, name: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number.`);
  }
}

/**
 * Scales a quantity from `baseServings` to `targetServings` and applies the
 * unit's rounding rule.
 *
 * - A `null`/`undefined` quantity (for example "salt to taste") stays `null`.
 * - Non-positive or non-finite servings throw a `RangeError`.
 * - Count units round to whole items, teaspoons to quarter units, grams to
 *   whole grams, and so on, as configured in `CONVERSION_TABLE`.
 */
export function scaleQuantity(
  quantity: number | null | undefined,
  unit: string | null | undefined,
  baseServings: number,
  targetServings: number,
): number | null {
  if (quantity === null || quantity === undefined) return null;
  if (typeof quantity !== 'number' || !Number.isFinite(quantity)) {
    throw new TypeError('quantity must be a finite number or null.');
  }
  assertPositiveServings(baseServings, 'baseServings');
  assertPositiveServings(targetServings, 'targetServings');

  const ratio = targetServings / baseServings;
  return roundQuantity(quantity * ratio, unit);
}

/** An ingredient reference carrying an optional name and declared density (g/ml). */
export interface IngredientReference {
  readonly name?: string;
  /** Declared density in grams per millilitre. */
  readonly density?: number | null;
}

/** Options accepted by conversion helpers. */
export interface ConversionOptions {
  /** Ingredient name, or a reference with a declared density (g/ml). */
  readonly ingredient?: string | IngredientReference | null;
  /** Explicit density in g/ml; takes precedence over the ingredient lookup. */
  readonly density?: number | null;
  /** Set to `false` to skip the per-unit rounding step. Defaults to `true`. */
  readonly round?: boolean;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function lookupDensityByName(name: string): number | null {
  const token = normalizeTokenText(name);
  if (token === '') return null;
  const direct = DENSITIES[token];
  if (direct !== undefined) return direct;
  const alias = DENSITY_ALIASES[token];
  if (alias !== undefined) {
    const aliased = DENSITIES[alias];
    if (aliased !== undefined) return aliased;
  }
  return null;
}

/**
 * Resolves the declared density (g/ml) for an ingredient name or reference.
 * Accepts `'rice'`, `'Basmati Rice'` (alias) or `{ name, density }`. Returns
 * `null` when no valid density is declared; never throws.
 */
export function getIngredientDensity(ingredient: unknown): number | null {
  let name: string | undefined;
  let explicit: number | null = null;

  if (typeof ingredient === 'string') {
    name = ingredient;
  } else if (ingredient !== null && typeof ingredient === 'object') {
    const ref = ingredient as { name?: unknown; density?: unknown };
    if (typeof ref.name === 'string') name = ref.name;
    if (isPositiveFinite(ref.density)) explicit = ref.density;
  }

  if (explicit !== null) return explicit;
  return name === undefined ? null : lookupDensityByName(name);
}

/** Machine-readable reasons a conversion may be refused. */
export type ConversionFailureReason =
  | 'INVALID_QUANTITY'
  | 'UNKNOWN_UNIT'
  | 'INVALID_DENSITY'
  | 'DENSITY_REQUIRED'
  | 'NON_CONVERTIBLE'
  | 'INVALID_SYSTEM';

/** Successful conversion with both rounded and exact quantities. */
export interface ConversionSuccess {
  readonly ok: true;
  /** Rounded quantity in the target unit (or exact when `round: false`). */
  readonly quantity: number;
  /** Unrounded quantity in the target unit. */
  readonly exact: number;
  /** Canonical target unit, or `''` for unitless quantities. */
  readonly unit: UnitKey | '';
  /** True when the conversion crossed volume and mass and therefore used a density. */
  readonly approximate: boolean;
  /** Density in g/ml used for a cross-dimension conversion, else `null`. */
  readonly density: number | null;
}

/** Refused conversion with a typed reason and human-readable message. */
export interface ConversionFailure {
  readonly ok: false;
  readonly reason: ConversionFailureReason;
  readonly message: string;
}

/** Discriminated result returned by all conversion helpers. */
export type ConversionResult = ConversionSuccess | ConversionFailure;

function failure(reason: ConversionFailureReason, message: string): ConversionFailure {
  return { ok: false, reason, message };
}

function resolveDensityOption(options: ConversionOptions): number | null | 'invalid' {
  if (options.density !== undefined && options.density !== null) {
    return isPositiveFinite(options.density) ? options.density : 'invalid';
  }
  if (options.ingredient === undefined || options.ingredient === null) return null;
  if (typeof options.ingredient === 'object') {
    const declared = options.ingredient.density;
    if (declared !== undefined && declared !== null) {
      return isPositiveFinite(declared) ? declared : 'invalid';
    }
  }
  return getIngredientDensity(options.ingredient);
}

/**
 * Converts a quantity between units.
 *
 * - Same-dimension conversions use the table's exact factors (volume <-> volume,
 *   mass <-> mass, and identical count units).
 * - Volume <-> mass conversions use the ingredient's declared density in g/ml
 *   (from `options.density`, `options.ingredient.density` or the density table).
 *   Missing density returns `DENSITY_REQUIRED`; invalid density returns
 *   `INVALID_DENSITY`.
 * - Count-based units (`piece`, `clove`, ...) and unitless ingredients are
 *   never mass- or volume-converted, even if a density is supplied.
 * - The target unit's rounding step is applied unless `options.round` is false.
 */
export function convertQuantity(
  quantity: number,
  fromUnit: string | null | undefined,
  toUnit: string | null | undefined,
  options: ConversionOptions = {},
): ConversionResult {
  if (typeof quantity !== 'number' || !Number.isFinite(quantity)) {
    return failure('INVALID_QUANTITY', 'Quantity must be a finite number.');
  }

  const from = normalizeUnit(fromUnit);
  const to = normalizeUnit(toUnit);
  if (from.kind === 'unknown') {
    return failure('UNKNOWN_UNIT', `Unknown source unit ${JSON.stringify(fromUnit)}.`);
  }
  if (to.kind === 'unknown') {
    return failure('UNKNOWN_UNIT', `Unknown target unit ${JSON.stringify(toUnit)}.`);
  }

  if (from.kind === 'unitless' || to.kind === 'unitless') {
    if (from.kind === 'unitless' && to.kind === 'unitless') {
      return {
        ok: true,
        quantity: cleanFloat(quantity),
        exact: quantity,
        unit: '',
        approximate: false,
        density: null,
      };
    }
    return failure(
      'NON_CONVERTIBLE',
      'Unitless ingredients cannot be converted to or from measured units.',
    );
  }

  const fromDef = from.unit;
  const toDef = to.unit;

  if (fromDef.dimension === 'count' || toDef.dimension === 'count') {
    if (
      fromDef.dimension === 'count' &&
      toDef.dimension === 'count' &&
      from.key === to.key
    ) {
      return {
        ok: true,
        quantity: cleanFloat(quantity),
        exact: quantity,
        unit: to.key,
        approximate: false,
        density: null,
      };
    }
    return failure(
      'NON_CONVERTIBLE',
      'Count-based and unitless ingredients are never converted to mass or volume.',
    );
  }

  const crossDimension = fromDef.dimension !== toDef.dimension;
  let density: number | null = null;
  let exact: number;

  if (!crossDimension) {
    exact = (quantity * fromDef.factorToBase) / toDef.factorToBase;
  } else {
    const resolved = resolveDensityOption(options);
    if (resolved === 'invalid') {
      return failure('INVALID_DENSITY', 'Density must be a positive finite number in g/ml.');
    }
    if (resolved === null) {
      return failure(
        'DENSITY_REQUIRED',
        `Converting ${fromDef.dimension} to ${toDef.dimension} requires a declared density in g/ml.`,
      );
    }
    density = resolved;
    const base = quantity * fromDef.factorToBase;
    exact =
      fromDef.dimension === 'volume'
        ? (base * density) / toDef.factorToBase
        : base / density / toDef.factorToBase;
  }

  const rounded =
    options.round === false ? exact : roundToStep(exact, toDef.step);

  return {
    ok: true,
    quantity: options.round === false ? exact : cleanFloat(rounded),
    exact,
    unit: to.key,
    approximate: crossDimension,
    density,
  };
}

/** Target measurement system for `convertToSystem`. */
export type TargetSystem = 'metric' | 'imperial';

function chooseTargetUnit(
  dimension: 'volume' | 'mass',
  baseAmount: number,
  system: TargetSystem,
): UnitKey {
  if (dimension === 'volume') {
    if (system === 'metric') return baseAmount >= 1000 ? 'l' : 'ml';
    if (baseAmount >= UNITS.gallon.factorToBase) return 'gallon';
    if (baseAmount >= UNITS.quart.factorToBase) return 'quart';
    // Pints are skipped for automatic display: 1 pint reads better as 2 cups.
    if (baseAmount >= UNITS.cup.factorToBase / 4) return 'cup';
    if (baseAmount >= UNITS.tbsp.factorToBase / 2) return 'tbsp';
    return 'tsp';
  }
  if (system === 'metric') return baseAmount >= 1000 ? 'kg' : 'g';
  return baseAmount >= UNITS.lb.factorToBase ? 'lb' : 'oz';
}

/**
 * Converts a quantity into the most readable unit of the requested system
 * (metric: ml/l, g/kg; imperial: tsp/tbsp/cup/quart/gallon, oz/lb).
 * Cross-dimension conversions use the ingredient's declared density exactly
 * like `convertQuantity`. Count and unitless ingredients are refused.
 */
export function convertToSystem(
  quantity: number,
  fromUnit: string | null | undefined,
  system: TargetSystem,
  options: ConversionOptions = {},
): ConversionResult {
  if (system !== 'metric' && system !== 'imperial') {
    return failure('INVALID_SYSTEM', `Unknown target system ${JSON.stringify(system)}.`);
  }
  if (typeof quantity !== 'number' || !Number.isFinite(quantity)) {
    return failure('INVALID_QUANTITY', 'Quantity must be a finite number.');
  }
  const from = normalizeUnit(fromUnit);
  if (from.kind === 'unknown') {
    return failure('UNKNOWN_UNIT', `Unknown source unit ${JSON.stringify(fromUnit)}.`);
  }
  if (from.kind === 'unitless') {
    return failure(
      'NON_CONVERTIBLE',
      'Unitless ingredients cannot be converted to a measurement system.',
    );
  }
  if (from.unit.dimension === 'count') {
    return failure(
      'NON_CONVERTIBLE',
      'Count-based ingredients are never converted to mass or volume.',
    );
  }
  if (from.unit.dimension !== 'volume' && from.unit.dimension !== 'mass') {
    return failure(
      'NON_CONVERTIBLE',
      'Only volume and mass units can be converted to a measurement system.',
    );
  }

  const baseAmount = quantity * from.unit.factorToBase;
  const targetUnit = chooseTargetUnit(from.unit.dimension, baseAmount, system);
  return convertQuantity(quantity, from.key, targetUnit, options);
}

/* -------------------------------------------------------------------------- */
/* Fractional rendering                                                       */
/* -------------------------------------------------------------------------- */

const FRACTION_DENOMINATORS = [2, 3, 4, 6, 8, 12, 16] as const;

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x;
}

/** A readable mixed fraction: whole part plus a reduced numerator/denominator. */
export interface MixedFraction {
  readonly negative: boolean;
  /** Absolute whole part, always >= 0. */
  readonly whole: number;
  readonly numerator: number;
  readonly denominator: number;
}

/**
 * Decomposes a number into a mixed fraction using common cooking
 * denominators (2, 3, 4, 6, 8 and, when `maxDenominator` is raised, 12 and 16).
 * Returns `null` when no fraction is within tolerance, signalling the caller
 * to fall back to a decimal. Never throws.
 */
export function toFraction(value: number, maxDenominator: number = 8): MixedFraction | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;

  const negative = value < 0;
  const abs = Math.abs(value);
  let whole = Math.floor(abs + 1e-9);
  const frac = abs - whole;

  if (frac < 1e-9) {
    return { negative: negative && whole !== 0, whole, numerator: 0, denominator: 1 };
  }
  if (1 - frac < 1e-9) {
    whole += 1;
    return { negative, whole, numerator: 0, denominator: 1 };
  }

  const tolerance = 0.02;
  let best: { numerator: number; denominator: number; error: number } | null = null;
  for (const denominator of FRACTION_DENOMINATORS) {
    if (denominator > maxDenominator) continue;
    for (let numerator = 1; numerator < denominator; numerator += 1) {
      if (gcd(numerator, denominator) !== 1) continue;
      const error = Math.abs(frac - numerator / denominator);
      if (error > tolerance) continue;
      if (
        best === null ||
        error < best.error - 1e-12 ||
        (Math.abs(error - best.error) <= 1e-12 && denominator < best.denominator)
      ) {
        best = { numerator, denominator, error };
      }
    }
  }

  if (best === null) return null;
  return {
    negative,
    whole,
    numerator: best.numerator,
    denominator: best.denominator,
  };
}

const PERSIAN_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'] as const;

function toPersianDigits(text: string): string {
  return text.replace(/[0-9]/g, (digit) => PERSIAN_DIGITS[Number(digit)] ?? digit);
}

function resolveFormatLocale(locale: unknown): LocaleCode {
  if (typeof locale === 'string') {
    const primary = locale.trim().toLowerCase().split(/[-_]/)[0];
    if (primary === 'fa') return 'fa';
  }
  return 'en';
}

function formatDecimalFallback(value: number, locale: LocaleCode): string {
  const abs = Math.abs(value);
  const rounded = Number(abs.toFixed(2));
  const negative = value < 0 && rounded !== 0;
  if (locale === 'fa') {
    const text = toPersianDigits(String(rounded)).replace('.', '٫');
    return `${negative ? '-' : ''}${text}`;
  }
  return `${negative ? '-' : ''}${String(rounded)}`;
}

/** Options accepted by `formatQuantity`. */
export interface FormatQuantityOptions {
  /** Largest denominator considered (default 8). */
  readonly maxDenominator?: number;
}

/**
 * Renders a quantity as a readable fraction.
 *
 * English (`en`): `1.5` -> `"1 1/2"`, `0.25` -> `"1/4"`, `2` -> `"2"`.
 * Persian (`fa`): `1.5` -> `"۱ و ۱/۲"`, `0.25` -> `"۱/۴"`, `2` -> `"۲"`.
 *
 * Values that do not land within tolerance of a common cooking fraction fall
 * back to a locale-aware decimal (at most two decimal places). Non-finite
 * input returns `''`; unknown locales fall back to English.
 */
export function formatQuantity(
  value: number,
  locale: unknown = 'en',
  options: FormatQuantityOptions = {},
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';

  const resolved = resolveFormatLocale(locale);
  const maxDenominator = options.maxDenominator ?? 8;
  const fraction = toFraction(value, maxDenominator);
  if (fraction === null) return formatDecimalFallback(value, resolved);

  const sign = fraction.negative ? '-' : '';
  if (fraction.numerator === 0) {
    const text = String(fraction.whole);
    return resolved === 'fa' ? `${sign}${toPersianDigits(text)}` : `${sign}${text}`;
  }

  const fractionText = `${fraction.numerator}/${fraction.denominator}`;
  if (resolved === 'fa') {
    const localizedFraction = toPersianDigits(fractionText);
    if (fraction.whole === 0) return `${sign}${localizedFraction}`;
    return `${sign}${toPersianDigits(String(fraction.whole))} و ${localizedFraction}`;
  }

  return fraction.whole === 0
    ? `${sign}${fractionText}`
    : `${sign}${fraction.whole} ${fractionText}`;
}

/**
 * Convenience helper that renders a quantity plus its localized unit label,
 * e.g. `formatQuantityWithUnit(0.5, 'cup', 'fa')` -> `"۱/۲ پیمانه"`.
 */
export function formatQuantityWithUnit(
  value: number,
  unit: string | null | undefined,
  locale: unknown = 'en',
): string {
  const quantity = formatQuantity(value, locale);
  if (quantity === '') return '';
  const label = getUnitLabel(unit, resolveFormatLocale(locale));
  return label === '' ? quantity : `${quantity} ${label}`;
}
