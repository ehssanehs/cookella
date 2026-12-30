/**
 * Localized labels for the cookbook surface (pages, export Markdown and print
 * view). Both supported locales define every key; TypeScript enforces the
 * shared shape so a missing Persian string fails compilation.
 */
import type { LocaleCode } from '../../i18n/locale.ts';

export interface CookbookStrings {
  brand: string;
  cookbookTitle: string;
  exportTitle: string;
  printTitle: string;
  favorites: string;
  collections: string;
  collection: string;
  notes: string;
  privateNotes: string;
  cookingHistory: string;
  savedAiRecipes: string;
  noFavorites: string;
  noCollections: string;
  noNotes: string;
  noHistory: string;
  noSavedAiRecipes: string;
  sortLabel: string;
  sortRecentlyAdded: string;
  sortAlphabetical: string;
  sortRating: string;
  exportedAt: string;
  ownerLabel: string;
  recipe: string;
  recipeId: string;
  addedOn: string;
  cookedOn: string;
  rating: string;
  unrated: string;
  personalRating: string;
  servings: string;
  category: string;
  totalTime: string;
  ingredients: string;
  steps: string;
  personalNote: string;
  aiGeneratedNotice: string;
  items: string;
  collectionPrivate: string;
  collectionShared: string;
  minutes: string;
  unauthorised: string;
  notFound: string;
  methodNotAllowed: string;
  invalidRequest: string;
  internalError: string;
  totals: string;
}

export const COOKBOOK_STRINGS: Readonly<Record<LocaleCode, CookbookStrings>> =
  Object.freeze({
    en: Object.freeze({
      brand: 'Cookella',
      cookbookTitle: 'My Cookbook',
      exportTitle: 'Cookbook export',
      printTitle: 'Cookbook print view',
      favorites: 'Favorites',
      collections: 'Collections',
      collection: 'Collection',
      notes: 'Notes',
      privateNotes: 'Private notes',
      cookingHistory: 'Cooking history',
      savedAiRecipes: 'Saved AI recipes',
      noFavorites: 'No favorite recipes yet.',
      noCollections: 'No collections yet.',
      noNotes: 'No private notes yet.',
      noHistory: 'No cooking history yet.',
      noSavedAiRecipes: 'No saved AI recipes yet.',
      sortLabel: 'Sort',
      sortRecentlyAdded: 'Recently added',
      sortAlphabetical: 'Alphabetical',
      sortRating: 'Rating',
      exportedAt: 'Exported at',
      ownerLabel: 'Cookbook owner',
      recipe: 'Recipe',
      recipeId: 'Recipe ID',
      addedOn: 'Added',
      cookedOn: 'Cooked',
      rating: 'Rating',
      unrated: 'Unrated',
      personalRating: 'Personal rating',
      servings: 'Servings',
      category: 'Category',
      totalTime: 'Total time',
      ingredients: 'Ingredients',
      steps: 'Steps',
      personalNote: 'Personal note',
      aiGeneratedNotice: 'This recipe was generated with AI assistance.',
      items: 'items',
      collectionPrivate: 'Private',
      collectionShared: 'Shared',
      minutes: 'minutes',
      unauthorised: 'Authentication is required to access the cookbook.',
      notFound: 'Cookbook resource not found.',
      methodNotAllowed: 'Method not allowed for this cookbook route.',
      invalidRequest: 'The cookbook request is invalid.',
      internalError: 'The cookbook request could not be completed.',
      totals: 'Totals',
    }),
    fa: Object.freeze({
      brand: 'کوکلا',
      cookbookTitle: 'کتاب آشپزی من',
      exportTitle: 'خروجی کتاب آشپزی',
      printTitle: 'نمای چاپ کتاب آشپزی',
      favorites: 'علاقه‌مندی‌ها',
      collections: 'مجموعه‌ها',
      collection: 'مجموعه',
      notes: 'یادداشت‌ها',
      privateNotes: 'یادداشت‌های خصوصی',
      cookingHistory: 'تاریخچه پخت',
      savedAiRecipes: 'دستورپخت‌های ذخیره‌شده هوش مصنوعی',
      noFavorites: 'هنوز دستورپخت مورد علاقه‌ای ندارید.',
      noCollections: 'هنوز مجموعه‌ای نساخته‌اید.',
      noNotes: 'هنوز یادداشت خصوصی ندارید.',
      noHistory: 'هنوز تاریخچه پختی ثبت نشده است.',
      noSavedAiRecipes: 'هنوز دستورپخت هوش مصنوعی ذخیره نکرده‌اید.',
      sortLabel: 'ترتیب',
      sortRecentlyAdded: 'تازه‌افزوده‌شده',
      sortAlphabetical: 'الفبایی',
      sortRating: 'امتیاز',
      exportedAt: 'زمان خروجی',
      ownerLabel: 'دارنده کتاب آشپزی',
      recipe: 'دستورپخت',
      recipeId: 'شناسه دستورپخت',
      addedOn: 'افزوده‌شده',
      cookedOn: 'پخته‌شده',
      rating: 'امتیاز',
      unrated: 'بدون امتیاز',
      personalRating: 'امتیاز شخصی',
      servings: 'تعداد نفرات',
      category: 'دسته‌بندی',
      totalTime: 'زمان کل',
      ingredients: 'مواد اولیه',
      steps: 'مراحل',
      personalNote: 'یادداشت شخصی',
      aiGeneratedNotice: 'این دستورپخت با کمک هوش مصنوعی تولید شده است.',
      items: 'مورد',
      collectionPrivate: 'خصوصی',
      collectionShared: 'اشتراکی',
      minutes: 'دقیقه',
      unauthorised: 'برای دسترسی به کتاب آشپزی باید وارد حساب کاربری شوید.',
      notFound: 'منبع کتاب آشپزی پیدا نشد.',
      methodNotAllowed: 'این روش درخواست برای مسیر کتاب آشپزی مجاز نیست.',
      invalidRequest: 'درخواست کتاب آشپزی نامعتبر است.',
      internalError: 'درخواست کتاب آشپزی کامل نشد.',
      totals: 'مجموع',
    }),
  });

/** Returns the label set for a locale, defaulting to English. */
export function getCookbookStrings(locale: unknown): CookbookStrings {
  return locale === 'fa' ? COOKBOOK_STRINGS.fa : COOKBOOK_STRINGS.en;
}
