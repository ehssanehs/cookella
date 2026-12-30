/**
 * Meal-plan model and date-range selection (PRD section 17.2).
 *
 * A meal plan is the (manual or AI-generated) output that maps calendar days
 * and meal types to recipes and serving counts. This module contains only pure
 * validation/selection helpers so both the AI meal-planning tools and the
 * shopping-list generator share one interpretation of plan dates and servings.
 *
 * All dates are plain `YYYY-MM-DD` calendar days. Arithmetic is performed in
 * UTC so results never depend on the host timezone.
 */
import type { LocaleCode } from '../../i18n/locale.ts';

export const MEAL_TYPES = [
  'breakfast',
  'brunch',
  'lunch',
  'dinner',
  'supper',
  'snack',
] as const;

export type MealType = (typeof MEAL_TYPES)[number];

export type MealPlanErrorCode =
  | 'INVALID_PLAN'
  | 'INVALID_DATE'
  | 'INVALID_RANGE';

export class MealPlanError extends Error {
  readonly code: MealPlanErrorCode;

  constructor(code: MealPlanErrorCode, message: string) {
    super(message);
    this.name = 'MealPlanError';
    this.code = code;
  }
}

export function isMealPlanError(value: unknown): value is MealPlanError {
  return value instanceof MealPlanError;
}

/** One planned meal: a recipe cooked for `servings` people on `date`. */
export interface MealPlanEntry {
  readonly id?: string;
  /** Calendar day in `YYYY-MM-DD` format. */
  readonly date: string;
  readonly mealType: MealType;
  readonly recipeId: string;
  /** Number of servings to cook for this meal. */
  readonly servings: number;
  readonly title?: string;
  readonly notes?: string;
}

/** A saved or generated plan covering `startDate`..`endDate` inclusive. */
export interface MealPlan {
  readonly id?: string;
  readonly title: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly householdSize?: number;
  readonly locale?: LocaleCode;
  readonly entries: readonly MealPlanEntry[];
}

export interface MealPlanDateRange {
  readonly from: string;
  readonly to: string;
}

export interface SelectedMealPlanEntries {
  readonly plan: MealPlan;
  readonly range: MealPlanDateRange;
  /** Inclusive calendar days covered by the requested range. */
  readonly dates: readonly string[];
  /** Days in `dates` for which at least one meal is planned. */
  readonly coveredDates: readonly string[];
  /** Entries whose date falls inside the range (plan order). */
  readonly entries: readonly MealPlanEntry[];
  /** Entries of the plan outside the range. */
  readonly excludedEntries: readonly MealPlanEntry[];
}

/** Maximum inclusive span accepted for one list, to bound generated arrays. */
export const MAX_MEAL_PLAN_RANGE_DAYS = 366;

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Validates a strict `YYYY-MM-DD` calendar date and returns it unchanged.
 * Rejects impossible dates such as `2026-02-30` and non-string values.
 */
export function parseMealPlanDate(value: unknown, label = 'date'): string {
  if (typeof value !== 'string') {
    throw new MealPlanError('INVALID_DATE', `${label} must be a YYYY-MM-DD string.`);
  }
  const match = ISO_DATE.exec(value);
  if (match === null) {
    throw new MealPlanError('INVALID_DATE', `${label} must use YYYY-MM-DD format.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new MealPlanError('INVALID_DATE', `${label} is not a real calendar date.`);
  }
  return value;
}

function toUtcMillis(date: string): number {
  const match = ISO_DATE.exec(date);
  if (match === null) {
    throw new MealPlanError('INVALID_DATE', 'Date must use YYYY-MM-DD format.');
  }
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function fromUtcMillis(millis: number): string {
  const date = new Date(millis);
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${pad(
    date.getUTCMonth() + 1,
  )}-${pad(date.getUTCDate())}`;
}

/** Days between two inclusive dates (1 for the same day). */
export function countInclusiveDays(from: string, to: string): number {
  const start = parseMealPlanDate(from, 'from');
  const end = parseMealPlanDate(to, 'to');
  if (start > end) {
    throw new MealPlanError('INVALID_RANGE', 'from must not be after to.');
  }
  const days = Math.round((toUtcMillis(end) - toUtcMillis(start)) / 86_400_000) + 1;
  if (days > MAX_MEAL_PLAN_RANGE_DAYS) {
    throw new MealPlanError(
      'INVALID_RANGE',
      `A shopping list range may span at most ${MAX_MEAL_PLAN_RANGE_DAYS} days.`,
    );
  }
  return days;
}

/** Enumerates every calendar day from `from` to `to`, inclusive. */
export function enumerateMealPlanDates(from: string, to: string): string[] {
  const days = countInclusiveDays(from, to);
  const start = toUtcMillis(parseMealPlanDate(from, 'from'));
  const dates: string[] = [];
  for (let offset = 0; offset < days; offset += 1) {
    dates.push(fromUtcMillis(start + offset * 86_400_000));
  }
  return dates;
}

function normalizeServings(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new MealPlanError(
      'INVALID_PLAN',
      'Meal servings must be a positive number.',
    );
  }
  return value;
}

function normalizeRecipeId(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string' || value.trim() === '') {
    throw new MealPlanError('INVALID_PLAN', 'Meal recipeId must be a non-empty string.');
  }
  return value.trim();
}

function normalizeMealType(value: unknown): MealType {
  if (typeof value !== 'string') {
    throw new MealPlanError('INVALID_PLAN', 'Meal mealType must be a string.');
  }
  const normalized = value.trim().toLowerCase();
  if ((MEAL_TYPES as readonly string[]).includes(normalized)) {
    return normalized as MealType;
  }
  throw new MealPlanError(
    'INVALID_PLAN',
    `Meal mealType must be one of: ${MEAL_TYPES.join(', ')}.`,
  );
}

/**
 * Validates and normalizes an untrusted meal-plan payload (for example the
 * structured output of the AI meal planner) into a `MealPlan`.
 *
 * Rules:
 *  - `startDate`/`endDate` are real `YYYY-MM-DD` dates and `startDate <= endDate`,
 *  - every entry has a real date inside the plan's own range, a known meal
 *    type, a recipe id and positive servings (defaulting to household size or 1),
 *  - an entry may not repeat the same recipe on the same date and meal type
 *    (that would double-count shopping quantities); different meals or days
 *    may reuse a recipe freely.
 */
export function normalizeMealPlan(input: unknown): MealPlan {
  if (!isPlainObject(input)) {
    throw new MealPlanError('INVALID_PLAN', 'Meal plan must be an object.');
  }
  const title =
    typeof input.title === 'string' && input.title.trim() !== ''
      ? input.title.trim()
      : 'Meal plan';
  const startDate = parseMealPlanDate(input.startDate, 'startDate');
  const endDate = parseMealPlanDate(input.endDate, 'endDate');
  if (startDate > endDate) {
    throw new MealPlanError(
      'INVALID_RANGE',
      'Meal plan startDate must not be after endDate.',
    );
  }
  countInclusiveDays(startDate, endDate);

  const householdSize =
    input.householdSize === undefined || input.householdSize === null
      ? undefined
      : normalizeServings(input.householdSize, 1);
  const defaultServings = householdSize ?? 1;

  if (!Array.isArray(input.entries)) {
    throw new MealPlanError('INVALID_PLAN', 'Meal plan entries must be an array.');
  }

  const seenSlots = new Set<string>();
  const entries: MealPlanEntry[] = [];
  input.entries.forEach((rawEntry, index) => {
    if (!isPlainObject(rawEntry)) {
      throw new MealPlanError('INVALID_PLAN', `Meal entry ${index} must be an object.`);
    }
    const date = parseMealPlanDate(rawEntry.date, `entries[${index}].date`);
    if (date < startDate || date > endDate) {
      throw new MealPlanError(
        'INVALID_PLAN',
        `Meal entry ${index} (${date}) is outside the plan range ${startDate}..${endDate}.`,
      );
    }
    const mealType = normalizeMealType(rawEntry.mealType);
    const recipeId = normalizeRecipeId(rawEntry.recipeId);
    const servings = normalizeServings(rawEntry.servings, defaultServings);
    const slot = `${date}\u0000${mealType}\u0000${recipeId}`;
    if (seenSlots.has(slot)) {
      throw new MealPlanError(
        'INVALID_PLAN',
        `Meal entry ${index} duplicates ${recipeId} on ${date} (${mealType}); combine the servings instead.`,
      );
    }
    seenSlots.add(slot);

    const entry: MealPlanEntry = {
      date,
      mealType,
      recipeId,
      servings,
      ...(typeof rawEntry.id === 'string' && rawEntry.id.trim() !== ''
        ? { id: rawEntry.id.trim() }
        : {}),
      ...(typeof rawEntry.title === 'string' ? { title: rawEntry.title } : {}),
      ...(typeof rawEntry.notes === 'string' ? { notes: rawEntry.notes } : {}),
    };
    entries.push(entry);
  });

  return {
    title,
    startDate,
    endDate,
    entries,
    ...(householdSize === undefined ? {} : { householdSize }),
    ...(input.locale === 'fa' || input.locale === 'en' ? { locale: input.locale } : {}),
    ...(typeof input.id === 'string' && input.id.trim() !== ''
      ? { id: input.id.trim() }
      : {}),
  };
}

/**
 * Selects the plan entries inside `[from, to]` (defaults to the plan's own
 * date range) and reports the exact covered days and excluded entries.
 */
export function selectMealPlanEntries(
  planInput: unknown,
  range?: Partial<MealPlanDateRange>,
): SelectedMealPlanEntries {
  const plan = normalizeMealPlan(planInput);
  const from = parseMealPlanDate(range?.from ?? plan.startDate, 'from');
  const to = parseMealPlanDate(range?.to ?? plan.endDate, 'to');
  countInclusiveDays(from, to);
  const dates = enumerateMealPlanDates(from, to);

  const entries: MealPlanEntry[] = [];
  const excludedEntries: MealPlanEntry[] = [];
  for (const entry of plan.entries) {
    if (entry.date >= from && entry.date <= to) entries.push(entry);
    else excludedEntries.push(entry);
  }

  const covered = new Set(entries.map((entry) => entry.date));
  const coveredDates = dates.filter((date) => covered.has(date));

  return {
    plan,
    range: { from, to },
    dates,
    coveredDates,
    entries,
    excludedEntries,
  };
}

export interface AggregatedPlanRecipe {
  readonly recipeId: string;
  /** Sum of servings across every selected meal that uses this recipe. */
  readonly servings: number;
  /** Number of selected meal entries using this recipe. */
  readonly entryCount: number;
  /** Sorted unique dates on which the recipe is planned. */
  readonly dates: readonly string[];
  /** Title hint from the first entry that carries one. */
  readonly title?: string;
}

/**
 * Sums the servings required per recipe across the selected entries, so a
 * recipe cooked on several days is added to the shopping list once with the
 * combined serving count instead of producing duplicate lines.
 */
export function aggregatePlanRecipeServings(
  entries: readonly MealPlanEntry[],
): AggregatedPlanRecipe[] {
  const byRecipe = new Map<
    string,
    { servings: number; entryCount: number; dates: Set<string>; title?: string }
  >();
  for (const entry of entries) {
    const existing = byRecipe.get(entry.recipeId);
    if (existing === undefined) {
      byRecipe.set(entry.recipeId, {
        servings: entry.servings,
        entryCount: 1,
        dates: new Set([entry.date]),
        ...(entry.title === undefined ? {} : { title: entry.title }),
      });
      continue;
    }
    existing.servings += entry.servings;
    existing.entryCount += 1;
    existing.dates.add(entry.date);
  }

  return [...byRecipe.entries()].map(([recipeId, aggregate]) => ({
    recipeId,
    servings: Number(aggregate.servings.toFixed(6)),
    entryCount: aggregate.entryCount,
    dates: [...aggregate.dates].sort(),
    ...(aggregate.title === undefined ? {} : { title: aggregate.title }),
  }));
}
