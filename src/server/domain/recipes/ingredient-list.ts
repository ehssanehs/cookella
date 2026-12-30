/**
 * Pure state model for the recipe ingredient-list composite: servings
 * stepper, metric/imperial toggle, serving-size scaling and per-line
 * presentation.
 *
 * This module is framework-agnostic, side-effect free and has no database,
 * filesystem, network or clock access. It consumes the pure conversion module
 * (`../units/conversion.ts`) for scaling, density-aware system conversion,
 * fraction rendering and localized unit labels, and the bilingual dictionary
 * (`./ingredient-list-strings.ts`) for every piece of UI chrome.
 *
 * Design rules:
 *  - Servings are whole numbers clamped to `[MIN_SERVINGS, MAX_SERVINGS]`.
 *  - Scaling happens first (`scaleQuantity` applies each unit's rounding
 *    step), then mass/volume lines are converted with `convertToSystem` for
 *    the selected measurement system using the ingredient's declared density
 *    (density only matters for cross-dimension conversions, but it is always
 *    forwarded so the display never guesses).
 *  - Count-based units (`piece`, `clove`, `pinch`, ...) and unitless lines
 *    (for example "salt to taste") are never converted between systems; count
 *    quantities are only scaled to whole items.
 *  - Every derived field needed by the React component and the HTML renderer
 *    lives on `IngredientListLine`, so both surfaces stay in lockstep.
 */
import {
  getDirection,
  resolveLocaleCode,
  type LocaleCode,
  type TextDirection,
} from '../../i18n/locale.ts';
import {
  convertToSystem,
  formatQuantity,
  getUnitLabel,
  normalizeUnit,
  scaleQuantity,
  type ConversionOptions,
  type UnitKey,
} from '../units/conversion.ts';
import {
  formatIngredientListMessage,
  getIngredientListStrings,
  type IngredientListStrings,
} from './ingredient-list-strings.ts';

/** Measurement systems selectable through the composite's toggle. */
export type MeasurementSystem = 'metric' | 'imperial';

/** Smallest serving count accepted by the stepper. */
export const MIN_SERVINGS = 1;

/** Largest serving count accepted by the stepper. */
export const MAX_SERVINGS = 99;

/** One ingredient in the source recipe, before scaling or conversion. */
export interface IngredientListSource {
  readonly id: string;
  readonly name: string;
  /** Base quantity for `baseServings`, or `null` for "to taste". */
  readonly quantity: number | null;
  /** Unit token (canonical key, alias, unknown token, or null/unitless). */
  readonly unit?: string | null;
  /** Declared density in g/ml, when the recipe pins one per ingredient. */
  readonly density?: number | null;
  readonly optional?: boolean;
  readonly note?: string | null;
}

/** Input accepted by `createIngredientListState`. */
export interface IngredientListRecipeInput {
  readonly ingredients: readonly IngredientListSource[];
  /** Serving count the recipe quantities are written for. */
  readonly baseServings: number;
  /** `en` or `fa`; unknown values fall back to English. */
  readonly locale?: string;
  /** Initial servings; defaults to `baseServings`. */
  readonly servings?: number;
  /** Initial measurement system; defaults to the recipe's first measured unit. */
  readonly unitSystem?: MeasurementSystem;
}

/** Source ingredient after sanitization, stored on the state for recomputation. */
export interface NormalizedIngredient {
  readonly id: string;
  readonly name: string;
  readonly quantity: number | null;
  readonly unit: string | null;
  readonly density: number | null;
  readonly optional: boolean;
  readonly note: string | null;
}

/** One fully derived ingredient line ready to render. */
export interface IngredientListLine {
  readonly id: string;
  readonly name: string;
  readonly note: string | null;
  readonly optional: boolean;
  /** Scaled and (when convertible) system-converted quantity; `null` for to-taste. */
  readonly quantity: number | null;
  /** Canonical unit key when known, otherwise the raw unit token, or `''`. */
  readonly unit: string;
  /** Localized unit label from the conversion table (or raw token). */
  readonly unitLabel: string;
  /** Fraction-rendered, locale-localized quantity (e.g. `1 1/2`, `۱ و ۱/۲`). */
  readonly displayQuantity: string;
  /** Quantity plus localized unit label; `''` for unmeasured lines. */
  readonly displayQuantityWithUnit: string;
  /** Always-numeric ASCII attribute value (`0` when unmeasured). */
  readonly quantityAttribute: string;
  /** Localized accessible name composed from the dictionary templates. */
  readonly accessibleLabel: string;
  /** True when the line belongs to a measurement system (mass or volume). */
  readonly convertible: boolean;
  /** True for count-based units (`piece`, `clove`, `pinch`, ...). */
  readonly countBased: boolean;
  /** True when the line has no numeric quantity ("to taste"). */
  readonly unmeasured: boolean;
  /** Scaled quantity before system conversion. */
  readonly scaledQuantity: number | null;
  /** Unit token exactly as supplied by the recipe. */
  readonly sourceUnit: string;
  /** True when conversion crossed mass/volume and used a density. */
  readonly approximate: boolean;
}

/** Complete immutable state of the ingredient-list composite. */
export interface IngredientListState {
  readonly baseServings: number;
  readonly servings: number;
  readonly unitSystem: MeasurementSystem;
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  readonly ingredients: readonly NormalizedIngredient[];
  readonly lines: readonly IngredientListLine[];
}

/** Actions accepted by `ingredientListReducer`. */
export type IngredientListAction =
  | { readonly type: 'SET_SERVINGS'; readonly servings: number }
  | { readonly type: 'INCREMENT_SERVINGS' }
  | { readonly type: 'DECREMENT_SERVINGS' }
  | { readonly type: 'SET_UNIT_SYSTEM'; readonly unitSystem: MeasurementSystem }
  | { readonly type: 'TOGGLE_UNIT_SYSTEM' }
  | { readonly type: 'SET_LOCALE'; readonly locale: string };

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Clamps a raw servings value to a whole number within the stepper bounds. */
export function normalizeServings(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return clampServings(fallback);
  }
  return clampServings(Math.round(value));
}

function clampServings(value: number): number {
  if (!Number.isFinite(value)) return MIN_SERVINGS;
  const rounded = Math.round(value);
  if (rounded < MIN_SERVINGS) return MIN_SERVINGS;
  if (rounded > MAX_SERVINGS) return MAX_SERVINGS;
  return rounded;
}

function normalizeIngredient(
  raw: IngredientListSource,
  index: number,
): NormalizedIngredient {
  const source = raw !== null && typeof raw === 'object' ? raw : ({} as IngredientListSource);
  const rawId = typeof source.id === 'string' ? source.id.trim() : '';
  const rawName = typeof source.name === 'string' ? source.name.trim() : '';
  const unit = typeof source.unit === 'string' ? source.unit.trim() : null;
  const note = typeof source.note === 'string' && source.note.trim() !== ''
    ? source.note.trim()
    : null;
  return Object.freeze({
    id: rawId === '' ? `ingredient-${index + 1}` : rawId,
    name: rawName,
    quantity: typeof source.quantity === 'number' && Number.isFinite(source.quantity)
      ? source.quantity
      : null,
    unit: unit === '' ? null : unit,
    density: isPositiveFinite(source.density) ? source.density : null,
    optional: source.optional === true,
    note,
  });
}

function normalizeIngredients(
  ingredients: readonly IngredientListSource[] | null | undefined,
): readonly NormalizedIngredient[] {
  if (!Array.isArray(ingredients)) return Object.freeze([]);
  return Object.freeze(
    ingredients.map((ingredient, index) => normalizeIngredient(ingredient, index)),
  );
}

/**
 * Picks the default display system from the recipe itself: the first
 * mass/volume unit decides. Count-only or empty recipes default to metric.
 */
export function detectMeasurementSystem(
  ingredients: readonly IngredientListSource[],
): MeasurementSystem {
  if (!Array.isArray(ingredients)) return 'metric';
  for (const ingredient of ingredients) {
    if (ingredient === null || typeof ingredient !== 'object') continue;
    const normalized = normalizeUnit(ingredient.unit ?? null);
    if (normalized.kind !== 'unit') continue;
    if (normalized.unit.dimension !== 'volume' && normalized.unit.dimension !== 'mass') {
      continue;
    }
    return normalized.unit.system === 'imperial' ? 'imperial' : 'metric';
  }
  return 'metric';
}

function unitExists(label: string): boolean {
  return label !== '';
}

function buildIngredientLine(
  ingredient: NormalizedIngredient,
  context: {
    readonly baseServings: number;
    readonly servings: number;
    readonly unitSystem: MeasurementSystem;
    readonly locale: LocaleCode;
    readonly strings: IngredientListStrings;
  },
): IngredientListLine {
  const { baseServings, servings, unitSystem, locale, strings } = context;
  const normalized = normalizeUnit(ingredient.unit);
  const sourceUnit = ingredient.unit ?? '';

  const scaledQuantity = ingredient.quantity === null
    ? null
    : scaleQuantity(ingredient.quantity, ingredient.unit, baseServings, servings);

  const countBased =
    normalized.kind === 'unit' && normalized.unit.dimension === 'count';
  const isMassOrVolume =
    normalized.kind === 'unit' &&
    (normalized.unit.dimension === 'volume' || normalized.unit.dimension === 'mass');

  let quantity: number | null = scaledQuantity;
  let unit: string = normalized.kind === 'unit' ? normalized.key : sourceUnit;
  let unitLabel = normalized.kind === 'unit' ? getUnitLabel(normalized.key, locale) : sourceUnit;
  let convertible = false;
  let approximate = false;

  if (scaledQuantity !== null && isMassOrVolume && normalized.kind === 'unit') {
    convertible = true;
    const options: ConversionOptions =
      ingredient.density !== null
        ? { ingredient: { name: ingredient.name, density: ingredient.density } }
        : { ingredient: ingredient.name };
    const converted = convertToSystem(scaledQuantity, normalized.key, unitSystem, options);
    if (converted.ok) {
      quantity = converted.quantity;
      unit = converted.unit;
      unitLabel = getUnitLabel(converted.unit, locale);
      approximate = converted.approximate;
    }
  }

  // Normalize "" labels (unknown/unitless units) so callers can test cleanly.
  if (!unitExists(unitLabel)) unitLabel = unit === '' ? '' : unit;

  const unmeasured = quantity === null;
  const displayQuantity = unmeasured || quantity === null ? '' : formatQuantity(quantity, locale);
  const displayQuantityWithUnit = unmeasured
    ? ''
    : unitLabel === ''
      ? displayQuantity
      : `${displayQuantity} ${unitLabel}`;

  let quantityPhrase = displayQuantityWithUnit;
  if (quantityPhrase === '') quantityPhrase = strings.toTaste;
  if (ingredient.optional) {
    quantityPhrase = formatIngredientListMessage(strings.ingredientLineOptionalLabel, {
      label: quantityPhrase,
      optional: strings.optional,
    });
  }
  if (ingredient.note !== null) {
    quantityPhrase = formatIngredientListMessage(strings.ingredientLineNoteLabel, {
      label: quantityPhrase,
      note: ingredient.note,
    });
  }
  const accessibleLabel = formatIngredientListMessage(strings.ingredientLineLabel, {
    name: ingredient.name,
    quantity: quantityPhrase,
  });

  return Object.freeze({
    id: ingredient.id,
    name: ingredient.name,
    note: ingredient.note,
    optional: ingredient.optional,
    quantity,
    unit,
    unitLabel,
    displayQuantity,
    displayQuantityWithUnit,
    quantityAttribute: unmeasured ? '0' : String(quantity),
    accessibleLabel,
    convertible,
    countBased,
    unmeasured,
    scaledQuantity,
    sourceUnit,
    approximate,
  });
}

function buildLines(
  ingredients: readonly NormalizedIngredient[],
  context: {
    readonly baseServings: number;
    readonly servings: number;
    readonly unitSystem: MeasurementSystem;
    readonly locale: LocaleCode;
  },
): readonly IngredientListLine[] {
  const strings = getIngredientListStrings(context.locale);
  return Object.freeze(
    ingredients.map((ingredient) =>
      buildIngredientLine(ingredient, { ...context, strings }),
    ),
  );
}

function assembleState(
  baseServings: number,
  servings: number,
  unitSystem: MeasurementSystem,
  locale: LocaleCode,
  ingredients: readonly NormalizedIngredient[],
): IngredientListState {
  const lines = buildLines(ingredients, {
    baseServings,
    servings,
    unitSystem,
    locale,
  });
  return Object.freeze({
    baseServings,
    servings,
    unitSystem,
    locale,
    direction: getDirection(locale),
    ingredients,
    lines,
  });
}

/**
 * Builds the initial immutable state from recipe data. Pure and deterministic:
 * the input is never mutated and no locale, database or clock is consulted.
 */
export function createIngredientListState(
  input: IngredientListRecipeInput,
): IngredientListState {
  const source = input !== null && typeof input === 'object'
    ? input
    : ({} as IngredientListRecipeInput);
  const ingredients = normalizeIngredients(source.ingredients);
  const baseServings = normalizeServings(source.baseServings, 1);
  const servings = source.servings === undefined
    ? baseServings
    : normalizeServings(source.servings, baseServings);
  const locale = resolveLocaleCode(source.locale);
  const requestedSystem = source.unitSystem;
  const unitSystem: MeasurementSystem =
    requestedSystem === 'metric' || requestedSystem === 'imperial'
      ? requestedSystem
      : detectMeasurementSystem(ingredients);

  return assembleState(baseServings, servings, unitSystem, locale, ingredients);
}

/**
 * Pure state reducer for the ingredient-list composite.
 *
 * Unknown actions, invalid values and no-op transitions return the previous
 * state reference unchanged. Every accepted serving, unit-system or locale
 * change recomputes all lines from the original recipe ingredients.
 */
export function ingredientListReducer(
  state: IngredientListState,
  action: IngredientListAction,
): IngredientListState {
  if (state === null || typeof state !== 'object') return state;
  if (action === null || typeof action !== 'object') return state;

  switch (action.type) {
    case 'SET_SERVINGS': {
      const next = normalizeServings(action.servings, state.servings);
      if (next === state.servings) return state;
      return assembleState(
        state.baseServings,
        next,
        state.unitSystem,
        state.locale,
        state.ingredients,
      );
    }
    case 'INCREMENT_SERVINGS': {
      if (state.servings >= MAX_SERVINGS) return state;
      return assembleState(
        state.baseServings,
        clampServings(state.servings + 1),
        state.unitSystem,
        state.locale,
        state.ingredients,
      );
    }
    case 'DECREMENT_SERVINGS': {
      if (state.servings <= MIN_SERVINGS) return state;
      return assembleState(
        state.baseServings,
        clampServings(state.servings - 1),
        state.unitSystem,
        state.locale,
        state.ingredients,
      );
    }
    case 'SET_UNIT_SYSTEM': {
      if (action.unitSystem !== 'metric' && action.unitSystem !== 'imperial') {
        return state;
      }
      if (action.unitSystem === state.unitSystem) return state;
      return assembleState(
        state.baseServings,
        state.servings,
        action.unitSystem,
        state.locale,
        state.ingredients,
      );
    }
    case 'TOGGLE_UNIT_SYSTEM': {
      const next: MeasurementSystem =
        state.unitSystem === 'metric' ? 'imperial' : 'metric';
      return assembleState(
        state.baseServings,
        state.servings,
        next,
        state.locale,
        state.ingredients,
      );
    }
    case 'SET_LOCALE': {
      const next = resolveLocaleCode(action.locale);
      if (next === state.locale) return state;
      return assembleState(
        state.baseServings,
        state.servings,
        state.unitSystem,
        next,
        state.ingredients,
      );
    }
    default:
      return state;
  }
}

/** Selector returning the derived lines for the current state. */
export function selectIngredientLines(
  state: IngredientListState,
): readonly IngredientListLine[] {
  return state.lines;
}

/** True when the servings stepper can still increase. */
export function canIncreaseServings(state: IngredientListState): boolean {
  return state.servings < MAX_SERVINGS;
}

/** True when the servings stepper can still decrease. */
export function canDecreaseServings(state: IngredientListState): boolean {
  return state.servings > MIN_SERVINGS;
}

/** Convenience: canonical display unit key type used by line builders. */
export type IngredientListUnitKey = UnitKey | '';
