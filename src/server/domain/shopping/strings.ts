/**
 * Localized labels for the shopping-list management surface (list pages and
 * rendered views). Both supported locales define every key; TypeScript
 * enforces the shared shape so a missing Persian string fails compilation.
 */
import type { LocaleCode } from '../../i18n/locale.ts';

export interface ShoppingStrings {
  brand: string;
  listTitle: string;
  empty: string;
  remaining: string;
  item: string;
  items: string;
  categoryLabel: string;
  'category.produce': string;
  'category.protein': string;
  'category.seafood': string;
  'category.dairy': string;
  'category.grains': string;
  'category.bakery': string;
  'category.pantry': string;
  'category.spices': string;
  'category.condiments': string;
  'category.frozen': string;
  'category.beverages': string;
  'category.other': string;
  purchased: string;
  unauthorised: string;
  notFound: string;
  methodNotAllowed: string;
  invalidRequest: string;
  internalError: string;
}

export const SHOPPING_STRINGS: Readonly<Record<LocaleCode, ShoppingStrings>> =
  Object.freeze({
    en: Object.freeze({
      brand: 'Cookella',
      listTitle: 'Shopping list',
      empty: 'This shopping list is empty.',
      remaining: '{count} remaining',
      item: 'item',
      items: 'items',
      categoryLabel: 'Category',
      'category.produce': 'Produce',
      'category.protein': 'Protein',
      'category.seafood': 'Seafood',
      'category.dairy': 'Dairy',
      'category.grains': 'Grains',
      'category.bakery': 'Bakery',
      'category.pantry': 'Pantry',
      'category.spices': 'Spices',
      'category.condiments': 'Condiments',
      'category.frozen': 'Frozen',
      'category.beverages': 'Beverages',
      'category.other': 'Other',
      purchased: 'Purchased',
      unauthorised: 'Authentication is required to access shopping lists.',
      notFound: 'Shopping list resource not found.',
      methodNotAllowed: 'Method not allowed for this shopping-list route.',
      invalidRequest: 'The shopping-list request is invalid.',
      internalError: 'The shopping-list request could not be completed.',
    }),
    fa: Object.freeze({
      brand: 'کوکلا',
      listTitle: 'فهرست خرید',
      empty: 'این فهرست خرید خالی است.',
      remaining: '{count} مورد باقی‌مانده',
      item: 'مورد',
      items: 'مورد',
      categoryLabel: 'دسته‌بندی',
      'category.produce': 'میوه و سبزیجات',
      'category.protein': 'پروتئین',
      'category.seafood': 'دریایی',
      'category.dairy': 'لبنیات',
      'category.grains': 'غلات',
      'category.bakery': 'نان و شیرینی',
      'category.pantry': 'خواروبار',
      'category.spices': 'ادویه‌ها',
      'category.condiments': 'چاشنی‌ها',
      'category.frozen': 'منجمد',
      'category.beverages': 'نوشیدنی‌ها',
      'category.other': 'سایر',
      purchased: 'خریداری‌شده',
      unauthorised: 'برای دسترسی به فهرست‌های خرید باید وارد حساب کاربری شوید.',
      notFound: 'منبع فهرست خرید پیدا نشد.',
      methodNotAllowed: 'این روش درخواست برای مسیر فهرست خرید مجاز نیست.',
      invalidRequest: 'درخواست فهرست خرید نامعتبر است.',
      internalError: 'درخواست فهرست خرید کامل نشد.',
    }),
  });

/** Returns the label set for a locale, defaulting to English. */
export function getShoppingStrings(locale: unknown): ShoppingStrings {
  return locale === 'fa' ? SHOPPING_STRINGS.fa : SHOPPING_STRINGS.en;
}

/** Returns the localized heading label for a grocery category. */
export function getShoppingCategoryLabel(
  category: string,
  strings: ShoppingStrings,
): string {
  const key = `category.${category.toLowerCase()}` as keyof ShoppingStrings;
  const label = strings[key];
  if (typeof label === 'string' && key !== 'categoryLabel') return label;
  return category === '' ? strings['category.other'] : category;
}
