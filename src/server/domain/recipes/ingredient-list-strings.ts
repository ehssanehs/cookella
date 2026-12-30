/**
 * Localized labels for the recipe ingredient-list composite (servings
 * stepper, measurement-system toggle, ingredient lines and empty state).
 *
 * Both supported locales define every key; TypeScript enforces the shared
 * shape so a missing Persian string fails compilation. Unit labels themselves
 * come from the conversion table (`getUnitLabel`) so that serving-size
 * scaling, shopping lists and this component all show the same localized
 * unit names.
 */
import { resolveLocaleCode, type LocaleCode } from '../../i18n/locale.ts';

/** Every localized string key used by the ingredient-list composite. */
export const INGREDIENT_LIST_MESSAGE_KEYS = [
  'heading',
  'controlsLabel',
  'servingsLabel',
  'servingsValue',
  'decreaseServings',
  'increaseServings',
  'unitSystemLabel',
  'unitSystemMetric',
  'unitSystemMetricLabel',
  'unitSystemImperial',
  'unitSystemImperialLabel',
  'listLabel',
  'ingredientLineLabel',
  'ingredientLineOptionalLabel',
  'ingredientLineNoteLabel',
  'toTaste',
  'optional',
  'noIngredients',
] as const;

/** A recipe ingredient-list dictionary key. */
export type IngredientListMessageKey =
  (typeof INGREDIENT_LIST_MESSAGE_KEYS)[number];

/** The full string table for one locale. */
export type IngredientListStrings = Readonly<
  Record<IngredientListMessageKey, string>
>;

const EN: IngredientListStrings = Object.freeze({
  heading: 'Ingredients',
  controlsLabel: 'Ingredient list controls',
  servingsLabel: 'Servings',
  servingsValue: '{count} servings',
  decreaseServings: 'Decrease servings',
  increaseServings: 'Increase servings',
  unitSystemLabel: 'Measurement system',
  unitSystemMetric: 'Metric',
  unitSystemMetricLabel: 'Show metric units',
  unitSystemImperial: 'Imperial',
  unitSystemImperialLabel: 'Show imperial units',
  listLabel: 'Recipe ingredients',
  ingredientLineLabel: '{name}: {quantity}',
  ingredientLineOptionalLabel: '{label} ({optional})',
  ingredientLineNoteLabel: '{label} ({note})',
  toTaste: 'to taste',
  optional: 'optional',
  noIngredients: 'No ingredients listed for this recipe.',
});

const FA: IngredientListStrings = Object.freeze({
  heading: 'مواد اولیه',
  controlsLabel: 'کنترل‌های فهرست مواد اولیه',
  servingsLabel: 'تعداد نفرات',
  servingsValue: '{count} نفر',
  decreaseServings: 'کاهش تعداد نفرات',
  increaseServings: 'افزایش تعداد نفرات',
  unitSystemLabel: 'سامانه اندازه‌گیری',
  unitSystemMetric: 'متریک',
  unitSystemMetricLabel: 'نمایش واحدهای متریک',
  unitSystemImperial: 'امپراتوری',
  unitSystemImperialLabel: 'نمایش واحدهای امپراتوری',
  listLabel: 'مواد اولیه دستور پخت',
  ingredientLineLabel: '{name}: {quantity}',
  ingredientLineOptionalLabel: '{label} ({optional})',
  ingredientLineNoteLabel: '{label} ({note})',
  toTaste: 'به دلخواه',
  optional: 'اختیاری',
  noIngredients: 'برای این دستور پخت هیچ ماده اولیه‌ای ثبت نشده است.',
});

/** Bilingual dictionary. Both locales define every key. */
export const INGREDIENT_LIST_DICTIONARY: Readonly<
  Record<LocaleCode, IngredientListStrings>
> = Object.freeze({ en: EN, fa: FA });

/** True when `key` is a known ingredient-list message key. */
export function isIngredientListMessageKey(
  key: unknown,
): key is IngredientListMessageKey {
  return (
    typeof key === 'string' &&
    (INGREDIENT_LIST_MESSAGE_KEYS as readonly string[]).includes(key)
  );
}

/** Returns the full string table for a locale (unknown input -> English). */
export function getIngredientListStrings(locale: unknown): IngredientListStrings {
  return INGREDIENT_LIST_DICTIONARY[resolveLocaleCode(locale)];
}

/** Values accepted for `{placeholder}` substitution. */
export type IngredientListMessageVars = Readonly<
  Record<string, string | number | undefined | null>
>;

/**
 * Replaces `{name}` tokens with supplied variables. Unknown tokens are left
 * untouched so a missing variable never renders `undefined`.
 */
export function formatIngredientListMessage(
  template: string,
  vars: IngredientListMessageVars = {},
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const value = vars[name];
    if (value === undefined || value === null) return match;
    return String(value);
  });
}

/** Localized message for `key`, with optional placeholder substitution. */
export function tIngredientList(
  locale: unknown,
  key: IngredientListMessageKey,
  vars: IngredientListMessageVars = {},
): string {
  const strings = getIngredientListStrings(locale);
  const template = isIngredientListMessageKey(key) ? strings[key] : '';
  return formatIngredientListMessage(template, vars);
}
