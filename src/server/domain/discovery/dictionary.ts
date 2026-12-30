/**
 * Bilingual UI dictionary for the country and region discovery pages
 * (PRD sections 3.1-3.2, 11, 12, 22.3-22.4).
 *
 * Every visible string on `/[locale]/countries`, `/[locale]/countries/[slug]`,
 * `/[locale]/regions` and `/[locale]/regions/[slug]` comes from this
 * dictionary, including empty-state messages. Both locales (`en`, `fa`) define
 * the exact same key set; `getDiscoveryStrings` resolves unknown locale input
 * to English and never throws.
 *
 * Messages may contain `{placeholder}` tokens. `formatDiscoveryMessage`
 * replaces them with supplied values and leaves unknown tokens untouched so a
 * missing variable can never render `undefined` into the page.
 */
import { resolveLocaleCode, type LocaleCode } from '../../i18n/locale.ts';

/** Every UI message key used by the discovery pages. */
export const DISCOVERY_MESSAGE_KEYS = [
  'discovery.navigation',
  'discovery.countriesLink',
  'discovery.regionsLink',
  'discovery.categoriesLink',
  'discovery.searchLink',
  'search.title',
  'search.subtitle',
  'search.filtersHeading',
  'search.filtersLandmark',
  'search.queryLabel',
  'search.queryPlaceholder',
  'search.ingredientLabel',
  'search.ingredientPlaceholder',
  'search.countryLabel',
  'search.categoryLabel',
  'search.difficultyLabel',
  'search.dietLabel',
  'search.excludeLabel',
  'search.prepTimeLabel',
  'search.cookTimeLabel',
  'search.totalTimeLabel',
  'search.servingsLabel',
  'search.minLabel',
  'search.maxLabel',
  'search.servingsMinLabel',
  'search.servingsMaxLabel',
  'search.ratingLabel',
  'search.popularityLabel',
  'search.premiumLabel',
  'search.any',
  'search.premium.free',
  'search.premium.premium',
  'search.sortLabel',
  'search.sort.relevance',
  'search.sort.newest',
  'search.sort.rating',
  'search.sort.time',
  'search.sort.popularity',
  'search.submit',
  'search.reset',
  'search.activeFilters',
  'search.resultsHeading',
  'search.resultsCount',
  'search.resultsCountOne',
  'search.resultsRange',
  'search.empty',
  'search.emptyFiltered',
  'search.localeSwitch',
  'search.diet.vegan',
  'search.diet.vegetarian',
  'search.diet.gluten-free',
  'search.diet.dairy-free',
  'search.diet.high-protein',
  'search.allergen.milk',
  'search.allergen.gluten',
  'search.allergen.egg',
  'search.allergen.nuts',
  'search.allergen.soy',
  'search.allergen.sesame',
  'empty.heading',
  'countries.title',
  'countries.subtitle',
  'countries.empty',
  'countries.total',
  'countries.view',
  'countries.recipeCount',
  'countries.regionCount',
  'country.back',
  'country.regionsHeading',
  'country.regionsEmpty',
  'country.recipesHeading',
  'country.recipesEmpty',
  'country.relatedCountries',
  'regions.title',
  'regions.subtitle',
  'regions.empty',
  'regions.total',
  'regions.view',
  'regions.recipeCount',
  'regions.countryLabel',
  'region.back',
  'region.relatedHeading',
  'region.relatedEmpty',
  'region.recipesHeading',
  'region.recipesEmpty',
  'region.countryLabel',
  'categories.title',
  'categories.subtitle',
  'categories.empty',
  'categories.total',
  'categories.view',
  'categories.recipeCount',
  'categories.subcategoryCount',
  'category.back',
  'category.recipesHeading',
  'category.recipesEmpty',
  'category.relatedCategories',
  'category.relatedCategoriesEmpty',
  'category.relatedCountries',
  'category.relatedCountriesEmpty',
  'category.sortLabel',
  'category.sort.newest',
  'category.sort.rating',
  'category.sort.time',
  'category.subcategoriesHeading',
  'category.parentLabel',
  'category.relation.parent',
  'category.relation.child',
  'category.relation.sibling',
  'recipes.total',
  'recipes.empty',
  'recipes.viewRecipe',
  'recipe.minutes',
  'recipe.servings',
  'recipe.premium',
  'recipe.free',
  'recipe.rating',
  'recipe.culturalBackground',
  'difficulty.easy',
  'difficulty.medium',
  'difficulty.hard',
  'pagination.previous',
  'pagination.next',
  'pagination.pageOf',
] as const;

export type DiscoveryMessageKey = (typeof DISCOVERY_MESSAGE_KEYS)[number];

export type DiscoveryStrings = Readonly<Record<DiscoveryMessageKey, string>>;

const EN: DiscoveryStrings = Object.freeze({
  'discovery.navigation': 'Discovery',
  'discovery.countriesLink': 'Countries',
  'discovery.regionsLink': 'Regions',
  'discovery.categoriesLink': 'Categories',
  'discovery.searchLink': 'Search',
  'search.title': 'Search recipes',
  'search.subtitle':
    'Combine ingredients, cuisines, times and dietary needs to find your next dish.',
  'search.filtersHeading': 'Filters',
  'search.filtersLandmark': 'Search filters',
  'search.queryLabel': 'Recipe name or keyword',
  'search.queryPlaceholder': 'e.g. saffron rice',
  'search.ingredientLabel': 'Ingredient',
  'search.ingredientPlaceholder': 'e.g. butter',
  'search.countryLabel': 'Country',
  'search.categoryLabel': 'Category',
  'search.difficultyLabel': 'Difficulty',
  'search.dietLabel': 'Dietary preference',
  'search.excludeLabel': 'Exclude allergens',
  'search.prepTimeLabel': 'Prep time (minutes)',
  'search.cookTimeLabel': 'Cook time (minutes)',
  'search.totalTimeLabel': 'Total time (minutes)',
  'search.servingsLabel': 'Servings',
  'search.minLabel': 'Minimum',
  'search.maxLabel': 'Maximum',
  'search.servingsMinLabel': 'Minimum servings',
  'search.servingsMaxLabel': 'Maximum servings',
  'search.ratingLabel': 'Minimum food rating',
  'search.popularityLabel': 'Minimum popularity',
  'search.premiumLabel': 'Access',
  'search.any': 'Any',
  'search.premium.free': 'Free only',
  'search.premium.premium': 'Premium only',
  'search.sortLabel': 'Sort results',
  'search.sort.relevance': 'Most relevant',
  'search.sort.newest': 'Newest',
  'search.sort.rating': 'Highest rated',
  'search.sort.time': 'Quickest',
  'search.sort.popularity': 'Most popular',
  'search.submit': 'Apply filters',
  'search.reset': 'Clear filters',
  'search.activeFilters': '{count} filters active',
  'search.resultsHeading': 'Results',
  'search.resultsCount': '{count} recipes found',
  'search.resultsCountOne': '1 recipe found',
  'search.resultsRange': 'Showing {from} to {to} of {total}',
  'search.empty':
    'No recipes match this search yet. Try different keywords or filters.',
  'search.emptyFiltered':
    'No recipes match the selected filters. Try removing a filter or widening your search.',
  'search.localeSwitch': 'Language',
  'search.diet.vegan': 'Vegan',
  'search.diet.vegetarian': 'Vegetarian',
  'search.diet.gluten-free': 'Gluten-free',
  'search.diet.dairy-free': 'Dairy-free',
  'search.diet.high-protein': 'High-protein',
  'search.allergen.milk': 'Milk',
  'search.allergen.gluten': 'Gluten',
  'search.allergen.egg': 'Egg',
  'search.allergen.nuts': 'Nuts',
  'search.allergen.soy': 'Soy',
  'search.allergen.sesame': 'Sesame',
  'empty.heading': 'Nothing here yet',
  'countries.title': 'Explore countries',
  'countries.subtitle':
    'Discover kitchens around the world by their country of origin.',
  'countries.empty': 'No countries are listed yet. Please check back soon.',
  'countries.total': '{count} countries',
  'countries.view': 'View country',
  'countries.recipeCount': '{count} recipes',
  'countries.regionCount': '{count} regions',
  'country.back': 'Back to all countries',
  'country.regionsHeading': 'Regions in this country',
  'country.regionsEmpty': 'No regions have been added for this country yet.',
  'country.recipesHeading': 'Recipes from this country',
  'country.recipesEmpty':
    'No recipes have been published for this country yet.',
  'country.relatedCountries': 'Other countries',
  'regions.title': 'Explore regions',
  'regions.subtitle':
    'Get to know regional kitchens and browse their local recipes.',
  'regions.empty': 'No regions are listed yet. Please check back soon.',
  'regions.total': '{count} regions',
  'regions.view': 'View region',
  'regions.recipeCount': '{count} recipes',
  'regions.countryLabel': 'Country',
  'region.back': 'Back to all regions',
  'region.relatedHeading': 'Related regions',
  'region.relatedEmpty':
    'No other regions are listed for this country yet.',
  'region.recipesHeading': 'Recipes from this region',
  'region.recipesEmpty':
    'No recipes have been published for this region yet.',
  'region.countryLabel': 'Country',
  'categories.title': 'Explore food categories',
  'categories.subtitle':
    'Browse recipes by course, meal type and style of dish.',
  'categories.empty':
    'No food categories are listed yet. Please check back soon.',
  'categories.total': '{count} categories',
  'categories.view': 'View category',
  'categories.recipeCount': '{count} recipes',
  'categories.subcategoryCount': '{count} subcategories',
  'category.back': 'Back to all categories',
  'category.recipesHeading': 'Recipes in this category',
  'category.recipesEmpty':
    'No recipes have been published in this category yet. Explore its related categories or the countries cooking it below, or check back soon.',
  'category.relatedCategories': 'Related categories',
  'category.relatedCategoriesEmpty': 'No related categories are listed yet.',
  'category.relatedCountries': 'Countries cooking this category',
  'category.relatedCountriesEmpty':
    'No published recipes from any country are linked to this category yet.',
  'category.sortLabel': 'Sort recipes',
  'category.sort.newest': 'Newest',
  'category.sort.rating': 'Highest rated',
  'category.sort.time': 'Quickest',
  'category.subcategoriesHeading': 'Subcategories',
  'category.parentLabel': 'Part of',
  'category.relation.parent': 'Parent category',
  'category.relation.child': 'Subcategory',
  'category.relation.sibling': 'Related category',
  'recipes.total': '{count} recipes',
  'recipes.empty': 'There are no recipes to show yet.',
  'recipes.viewRecipe': 'View recipe',
  'recipe.minutes': '{minutes} min',
  'recipe.servings': 'Serves {servings}',
  'recipe.premium': 'Premium',
  'recipe.free': 'Free',
  'recipe.rating': '{rating} out of 5',
  'recipe.culturalBackground': 'Cultural background',
  'difficulty.easy': 'Easy',
  'difficulty.medium': 'Medium',
  'difficulty.hard': 'Hard',
  'pagination.previous': 'Previous page',
  'pagination.next': 'Next page',
  'pagination.pageOf': 'Page {page} of {pages}',
});

const FA: DiscoveryStrings = Object.freeze({
  'discovery.navigation': 'کاوش',
  'discovery.countriesLink': 'کشورها',
  'discovery.regionsLink': 'مناطق',
  'discovery.categoriesLink': 'دسته‌بندی‌ها',
  'discovery.searchLink': 'جستجو',
  'search.title': 'جستجوی دستور پخت',
  'search.subtitle':
    'مواد اولیه، آشپزخانه‌ها، زمان و نیازهای غذایی را ترکیب کنید تا غذای بعدی‌تان را پیدا کنید.',
  'search.filtersHeading': 'فیلترها',
  'search.filtersLandmark': 'فیلترهای جستجو',
  'search.queryLabel': 'نام دستور پخت یا کلیدواژه',
  'search.queryPlaceholder': 'مثلاً برنج زعفرانی',
  'search.ingredientLabel': 'ماده اولیه',
  'search.ingredientPlaceholder': 'مثلاً کره',
  'search.countryLabel': 'کشور',
  'search.categoryLabel': 'دسته‌بندی',
  'search.difficultyLabel': 'سطح دشواری',
  'search.dietLabel': 'ترجیح غذایی',
  'search.excludeLabel': 'حذف آلرژن‌ها',
  'search.prepTimeLabel': 'زمان آماده‌سازی (دقیقه)',
  'search.cookTimeLabel': 'زمان پخت (دقیقه)',
  'search.totalTimeLabel': 'زمان کل (دقیقه)',
  'search.servingsLabel': 'تعداد نفرات',
  'search.minLabel': 'کمینه',
  'search.maxLabel': 'بیشینه',
  'search.servingsMinLabel': 'کمینه نفرات',
  'search.servingsMaxLabel': 'بیشینه نفرات',
  'search.ratingLabel': 'کمینه امتیاز غذا',
  'search.popularityLabel': 'کمینه محبوبیت',
  'search.premiumLabel': 'دسترسی',
  'search.any': 'همه',
  'search.premium.free': 'فقط رایگان',
  'search.premium.premium': 'فقط ویژه',
  'search.sortLabel': 'چیدمان نتایج',
  'search.sort.relevance': 'مرتبط‌ترین',
  'search.sort.newest': 'تازه‌ترین',
  'search.sort.rating': 'بهترین امتیاز',
  'search.sort.time': 'سریع‌ترین',
  'search.sort.popularity': 'محبوب‌ترین',
  'search.submit': 'اعمال فیلترها',
  'search.reset': 'پاک کردن فیلترها',
  'search.activeFilters': '{count} فیلتر فعال',
  'search.resultsHeading': 'نتایج',
  'search.resultsCount': '{count} دستور پخت یافت شد',
  'search.resultsCountOne': 'یک دستور پخت یافت شد',
  'search.resultsRange': 'نمایش {from} تا {to} از {total}',
  'search.empty':
    'هنوز دستور پختی با این جستجو مطابقت ندارد. کلیدواژه‌ها یا فیلترهای دیگری را امتحان کنید.',
  'search.emptyFiltered':
    'هیچ دستور پختی با فیلترهای انتخاب‌شده مطابقت ندارد. یک فیلتر را بردارید یا جستجو را گسترده‌تر کنید.',
  'search.localeSwitch': 'زبان',
  'search.diet.vegan': 'وگان',
  'search.diet.vegetarian': 'گیاه‌خواری',
  'search.diet.gluten-free': 'بدون گلوتن',
  'search.diet.dairy-free': 'بدون لبنیات',
  'search.diet.high-protein': 'پروتئین بالا',
  'search.allergen.milk': 'شیر',
  'search.allergen.gluten': 'گلوتن',
  'search.allergen.egg': 'تخم‌مرغ',
  'search.allergen.nuts': 'مغزها',
  'search.allergen.soy': 'سویا',
  'search.allergen.sesame': 'کنجد',
  'empty.heading': 'هنوز چیزی اینجا نیست',
  'countries.title': 'کشورها را کاوش کنید',
  'countries.subtitle':
    'آشپزخانه‌های جهان را بر پایه کشور خاستگاهشان کشف کنید.',
  'countries.empty':
    'هنوز هیچ کشوری فهرست نشده است. لطفاً بعداً دوباره سر بزنید.',
  'countries.total': '{count} کشور',
  'countries.view': 'مشاهده کشور',
  'countries.recipeCount': '{count} دستور پخت',
  'countries.regionCount': '{count} منطقه',
  'country.back': 'بازگشت به همه کشورها',
  'country.regionsHeading': 'مناطق این کشور',
  'country.regionsEmpty': 'هنوز منطقه‌ای برای این کشور ثبت نشده است.',
  'country.recipesHeading': 'دستور پخت‌های این کشور',
  'country.recipesEmpty':
    'هنوز دستور پختی برای این کشور منتشر نشده است.',
  'country.relatedCountries': 'کشورهای دیگر',
  'regions.title': 'مناطق را کاوش کنید',
  'regions.subtitle':
    'با آشپزخانه‌های منطقه‌ای آشنا شوید و دستور پخت‌های محلی آن‌ها را ببینید.',
  'regions.empty':
    'هنوز هیچ منطقه‌ای فهرست نشده است. لطفاً بعداً دوباره سر بزنید.',
  'regions.total': '{count} منطقه',
  'regions.view': 'مشاهده منطقه',
  'regions.recipeCount': '{count} دستور پخت',
  'regions.countryLabel': 'کشور',
  'region.back': 'بازگشت به همه مناطق',
  'region.relatedHeading': 'مناطق مرتبط',
  'region.relatedEmpty': 'هنوز منطقه مرتبط دیگری ثبت نشده است.',
  'region.recipesHeading': 'دستور پخت‌های این منطقه',
  'region.recipesEmpty':
    'هنوز دستور پختی برای این منطقه منتشر نشده است.',
  'region.countryLabel': 'کشور',
  'categories.title': 'دسته‌بندی‌های غذا را کاوش کنید',
  'categories.subtitle':
    'دستور پخت‌ها را بر پایه دوره غذا، نوع وعده و سبک بشقاب مرور کنید.',
  'categories.empty':
    'هنوز هیچ دسته‌بندی غذایی فهرست نشده است. لطفاً بعداً دوباره سر بزنید.',
  'categories.total': '{count} دسته‌بندی',
  'categories.view': 'مشاهده دسته‌بندی',
  'categories.recipeCount': '{count} دستور پخت',
  'categories.subcategoryCount': '{count} زیردسته',
  'category.back': 'بازگشت به همه دسته‌بندی‌ها',
  'category.recipesHeading': 'دستور پخت‌های این دسته‌بندی',
  'category.recipesEmpty':
    'هنوز دستور پختی در این دسته‌بندی منتشر نشده است. دسته‌بندی‌های مرتبط یا کشورهایی را که این غذا را می‌پزند در پایین ببینید، یا بعداً دوباره سر بزنید.',
  'category.relatedCategories': 'دسته‌بندی‌های مرتبط',
  'category.relatedCategoriesEmpty':
    'هنوز دسته‌بندی مرتبطی فهرست نشده است.',
  'category.relatedCountries': 'کشورهایی که این دسته‌بندی را می‌پزند',
  'category.relatedCountriesEmpty':
    'هنوز دستور پختی از هیچ کشوری به این دسته‌بندی پیوند داده نشده است.',
  'category.sortLabel': 'چیدمان دستور پخت‌ها',
  'category.sort.newest': 'تازه‌ترین',
  'category.sort.rating': 'بهترین امتیاز',
  'category.sort.time': 'سریع‌ترین',
  'category.subcategoriesHeading': 'زیردسته‌ها',
  'category.parentLabel': 'زیرمجموعه',
  'category.relation.parent': 'دسته‌بندی والد',
  'category.relation.child': 'زیردسته',
  'category.relation.sibling': 'دسته‌بندی مرتبط',
  'recipes.total': '{count} دستور پخت',
  'recipes.empty': 'هنوز دستور پختی برای نمایش وجود ندارد.',
  'recipes.viewRecipe': 'مشاهده دستور پخت',
  'recipe.minutes': '{minutes} دقیقه',
  'recipe.servings': 'برای {servings} نفر',
  'recipe.premium': 'ویژه',
  'recipe.free': 'رایگان',
  'recipe.rating': '{rating} از ۵',
  'recipe.culturalBackground': 'پیشینه فرهنگی',
  'difficulty.easy': 'آسان',
  'difficulty.medium': 'متوسط',
  'difficulty.hard': 'دشوار',
  'pagination.previous': 'صفحه قبل',
  'pagination.next': 'صفحه بعد',
  'pagination.pageOf': 'صفحه {page} از {pages}',
});

/** Dictionary keyed by locale. Both locales define every key. */
export const DISCOVERY_DICTIONARY: Readonly<
  Record<LocaleCode, DiscoveryStrings>
> = Object.freeze({ en: EN, fa: FA });

/** True when `key` is a known discovery message key. */
export function isDiscoveryMessageKey(
  key: unknown,
): key is DiscoveryMessageKey {
  return (
    typeof key === 'string' &&
    (DISCOVERY_MESSAGE_KEYS as readonly string[]).includes(key)
  );
}

/** Returns the full string table for a locale (unknown input -> English). */
export function getDiscoveryStrings(locale: unknown): DiscoveryStrings {
  return DISCOVERY_DICTIONARY[resolveLocaleCode(locale)];
}

/**
 * Looks up a single message. Unknown keys return `''` instead of throwing so
 * a typo can never crash a page render.
 */
export function getDiscoveryMessage(
  locale: unknown,
  key: DiscoveryMessageKey,
): string {
  const strings = getDiscoveryStrings(locale);
  return isDiscoveryMessageKey(key) ? strings[key] : '';
}

/** Values accepted for `{placeholder}` substitution. */
export type DiscoveryMessageVars = Readonly<
  Record<string, string | number | undefined | null>
>;

/**
 * Replaces `{name}` tokens in `template` with the matching variable. Missing
 * or null variables leave the token untouched; numbers are rendered in Latin
 * digits so URLs and counts remain unambiguous in both locales.
 */
export function formatDiscoveryMessage(
  template: string,
  vars: DiscoveryMessageVars = {},
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const value = vars[name];
    if (value === undefined || value === null) return match;
    return String(value);
  });
}

/** Localized message for `key` with placeholders substituted. */
export function tDiscovery(
  locale: unknown,
  key: DiscoveryMessageKey,
  vars: DiscoveryMessageVars = {},
): string {
  return formatDiscoveryMessage(getDiscoveryMessage(locale, key), vars);
}
