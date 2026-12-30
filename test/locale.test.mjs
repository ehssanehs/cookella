import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DEFAULT_LOCALE,
  DEFAULT_SITE_URL,
  HREFLANG_X_DEFAULT,
  LOCALES,
  LOCALE_LIST,
  SUPPORTED_LOCALES,
  buildCanonicalUrl,
  buildHreflangAlternates,
  buildLocalizedPath,
  formatCurrency,
  formatDate,
  formatDateTime,
  formatList,
  formatNumber,
  formatPercent,
  formatRelativeTime,
  formatTime,
  formatUnit,
  getDirection,
  getHtmlAttributes,
  isLocaleCode,
  isRtl,
  localeFromPathname,
  normalizePath,
  parseLocale,
  resolveLocale,
  resolveLocaleCode,
  validateLocale,
} from '../src/server/i18n/locale.ts';

const PERSIAN_DIGITS = /[۰-۹]/;

function assertInvalidResult(result, input) {
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, 'object');
  assert.equal(result.error.code, 'INVALID_LOCALE');
  assert.equal(typeof result.error.message, 'string');
  assert.deepEqual(result.error.supportedLocales, ['en', 'fa']);
  assert.equal(result.error.input, input);
}

/* ----------------------------- registry ---------------------------------- */

test('registry exposes en (ltr) and fa (rtl) in a stable order', () => {
  assert.deepEqual([...SUPPORTED_LOCALES], ['en', 'fa']);
  assert.deepEqual(SUPPORTED_LOCALES, ['en', 'fa']);
  assert.equal(DEFAULT_LOCALE, 'en');
  assert.deepEqual(
    LOCALE_LIST.map((entry) => entry.code),
    ['en', 'fa'],
  );
  assert.equal(LOCALES.en.code, 'en');
  assert.equal(LOCALES.en.direction, 'ltr');
  assert.equal(LOCALES.fa.code, 'fa');
  assert.equal(LOCALES.fa.direction, 'rtl');
  assert.equal(LOCALES.fa.nativeName, 'فارسی');
  assert.equal(LOCALES.en.languageTag, 'en');
  assert.equal(LOCALES.fa.languageTag, 'fa');
  assert.equal(LOCALES.en.calendar, 'gregory');
  assert.equal(LOCALES.fa.calendar, 'persian');
  assert.equal(Object.isFrozen(LOCALES), true);
  assert.equal(Object.isFrozen(LOCALES.en), true);
  assert.equal(Object.isFrozen(LOCALE_LIST), true);
});

test('getDirection returns rtl for fa and ltr for en', () => {
  assert.equal(getDirection('fa'), 'rtl');
  assert.equal(getDirection('en'), 'ltr');
  assert.equal(isRtl('fa'), true);
  assert.equal(isRtl('en'), false);
});

test('getDirection and isRtl never throw for unknown input', () => {
  for (const value of ['de', 'ar', '', null, undefined, 42, {}, [], Symbol('x')]) {
    assert.doesNotThrow(() => getDirection(value));
    assert.equal(getDirection(value), 'ltr');
    assert.equal(isRtl(value), false);
  }
});

test('getHtmlAttributes provides lang and dir for document root', () => {
  assert.deepEqual(getHtmlAttributes('fa'), { lang: 'fa', dir: 'rtl' });
  assert.deepEqual(getHtmlAttributes('en'), { lang: 'en', dir: 'ltr' });
  // Unknown locale resolves to the safe default.
  assert.deepEqual(getHtmlAttributes('xx'), { lang: 'en', dir: 'ltr' });
  assert.deepEqual(getHtmlAttributes(null), { lang: 'en', dir: 'ltr' });
});

/* --------------------------- validation ---------------------------------- */

test('validateLocale accepts en and fa with their definitions', () => {
  for (const code of ['en', 'fa']) {
    const result = validateLocale(code);
    assert.equal(result.ok, true);
    assert.equal(result.locale, code);
    assert.equal(result.definition, LOCALES[code]);
    assert.equal(result.definition.direction, code === 'fa' ? 'rtl' : 'ltr');
  }
});

test('validateLocale rejects every unsupported value with a typed result', () => {
  const rejected = [
    'de',
    'ar',
    'fr',
    'xx',
    '',
    'EN',
    'FA',
    ' en',
    'en ',
    'fa-IR',
    'en-US',
    'fa_IR',
    '/fa',
    'persian',
    '0',
    null,
    undefined,
    0,
    1,
    true,
    false,
    NaN,
    {},
    [],
    ['fa'],
    Symbol('fa'),
    10n,
  ];

  for (const input of rejected) {
    let result;
    assert.doesNotThrow(() => {
      result = validateLocale(input);
    });
    assertInvalidResult(result, input);
    assert.equal(result.locale, undefined);
  }
});

test('isLocaleCode only accepts exact registry codes', () => {
  assert.equal(isLocaleCode('en'), true);
  assert.equal(isLocaleCode('fa'), true);
  for (const value of ['EN', 'Fa', 'en-US', 'de', '', null, undefined, 1, {}]) {
    assert.equal(isLocaleCode(value), false);
  }
});

/* ----------------------------- parsing ----------------------------------- */

test('parseLocale is lenient for tags, casing and leading paths', () => {
  const cases = [
    ['en', 'en'],
    ['fa', 'fa'],
    ['FA', 'fa'],
    ['EN', 'en'],
    ['  fa  ', 'fa'],
    ['fa-IR', 'fa'],
    ['fa_IR', 'fa'],
    ['en-US', 'en'],
    ['en_US', 'en'],
    ['/fa', 'fa'],
    ['/en/', 'en'],
    ['/fa/recipes/pasta', 'fa'],
    ['/fa?page=2', 'fa'],
    ['fa?x=/en', 'fa'],
    ['fa/recipes', 'fa'],
    ['https://cookella.example/fa/recipes/pasta?x=1#top', 'fa'],
    ['https://cookella.example/en', 'en'],
  ];

  for (const [input, expected] of cases) {
    const result = parseLocale(input);
    assert.equal(result.ok, true, `expected ${JSON.stringify(input)} to parse`);
    assert.equal(result.locale, expected);
    assert.equal(result.definition, LOCALES[expected]);
  }
});

test('parseLocale returns a typed invalid result for unsupported input', () => {
  const rejected = [
    'de',
    'de-DE',
    'ar',
    'ar-EG',
    'faq',
    'english',
    'persian',
    '',
    '   ',
    '/',
    '/recipes/pasta',
    '/recipes/fa',
    'https://cookella.example/recipes',
    'https://',
    null,
    undefined,
    7,
    {},
    [],
    true,
    Symbol('fa'),
  ];

  for (const input of rejected) {
    let result;
    assert.doesNotThrow(() => {
      result = parseLocale(input);
    });
    assertInvalidResult(result, input);
  }
});

test('resolveLocaleCode and resolveLocale fall back without throwing', () => {
  assert.equal(resolveLocaleCode('fa'), 'fa');
  assert.equal(resolveLocaleCode('fa-IR'), 'fa');
  assert.equal(resolveLocaleCode('de'), 'en');
  assert.equal(resolveLocaleCode(undefined), 'en');
  assert.equal(resolveLocaleCode(Symbol('x')), 'en');
  assert.equal(resolveLocale('fa'), LOCALES.fa);
  assert.equal(resolveLocale('unknown'), LOCALES.en);
  assert.equal(resolveLocale({}), LOCALES.en);
});

test('localeFromPathname reads only the first path segment', () => {
  assert.equal(localeFromPathname('/en'), 'en');
  assert.equal(localeFromPathname('/fa'), 'fa');
  assert.equal(localeFromPathname('/FA'), 'fa');
  assert.equal(localeFromPathname('/fa/recipes/pasta'), 'fa');
  assert.equal(localeFromPathname('/en/recipes?page=2#top'), 'en');
  assert.equal(localeFromPathname('https://cookella.example/fa/recipes'), 'fa');
  assert.equal(localeFromPathname('/recipes/fa'), null);
  assert.equal(localeFromPathname('/recipes'), null);
  assert.equal(localeFromPathname('/'), null);
  assert.equal(localeFromPathname(''), null);
  assert.equal(localeFromPathname('fa-IR'), null);
  assert.equal(localeFromPathname(null), null);
  assert.equal(localeFromPathname(undefined), null);
  assert.equal(localeFromPathname(12), null);
});

/* ------------------------------ paths ------------------------------------ */

test('normalizePath strips prefix, query, hash and resolves dot segments', () => {
  assert.equal(normalizePath(''), '/');
  assert.equal(normalizePath('/'), '/');
  assert.equal(normalizePath('recipes/pasta'), '/recipes/pasta');
  assert.equal(normalizePath('/en/recipes/pasta'), '/recipes/pasta');
  assert.equal(normalizePath('/fa/recipes/pasta/'), '/recipes/pasta');
  assert.equal(normalizePath('/fa'), '/');
  assert.equal(normalizePath('/recipes//pasta///'), '/recipes/pasta');
  assert.equal(normalizePath('/fa/a/./b/../c'), '/a/c');
  assert.equal(normalizePath('/fa/a/../b'), '/b');
  assert.equal(normalizePath('/fa/recipes?page=2#top'), '/recipes');
  assert.equal(normalizePath('recipes?x=1'), '/recipes');
  assert.equal(normalizePath('\\fa\\recipes\\pasta'), '/recipes/pasta');
  assert.equal(normalizePath('https://cookella.example/fa/recipes/pasta?x=1'), '/recipes/pasta');
  assert.equal(normalizePath(null), '/');
  assert.equal(normalizePath(42), '/');
});

test('buildLocalizedPath produces locale-prefixed absolute paths', () => {
  assert.equal(buildLocalizedPath('/recipes', 'en'), '/en/recipes');
  assert.equal(buildLocalizedPath('/recipes', 'fa'), '/fa/recipes');
  assert.equal(buildLocalizedPath('/recipes/pasta', 'fa'), '/fa/recipes/pasta');
  assert.equal(buildLocalizedPath('recipes/pasta', 'en'), '/en/recipes/pasta');
  assert.equal(buildLocalizedPath('/', 'en'), '/en');
  assert.equal(buildLocalizedPath('/', 'fa'), '/fa');
  assert.equal(buildLocalizedPath('', 'fa'), '/fa');
  // Swapping the locale replaces the existing prefix rather than stacking it.
  assert.equal(buildLocalizedPath('/en/recipes/pasta', 'fa'), '/fa/recipes/pasta');
  assert.equal(buildLocalizedPath('/fa/recipes/pasta', 'en'), '/en/recipes/pasta');
  assert.equal(buildLocalizedPath('/fa', 'en'), '/en');
  assert.equal(buildLocalizedPath('/fa/recipes/', 'en'), '/en/recipes');
  assert.equal(buildLocalizedPath('/recipes?page=2#top', 'fa'), '/fa/recipes');
  assert.equal(buildLocalizedPath('/a/../recipes', 'en'), '/en/recipes');
});

test('buildLocalizedPath honors trailingSlash and never throws on bad locale', () => {
  assert.equal(buildLocalizedPath('/recipes', 'en', { trailingSlash: true }), '/en/recipes/');
  assert.equal(buildLocalizedPath('/', 'fa', { trailingSlash: true }), '/fa/');
  assert.equal(buildLocalizedPath('/recipes', 'en', { trailingSlash: false }), '/en/recipes');
  assert.equal(buildLocalizedPath('/recipes', 'de'), '/en/recipes');
  assert.equal(buildLocalizedPath('/recipes', null), '/en/recipes');
  assert.equal(buildLocalizedPath('/recipes', Symbol('fa')), '/en/recipes');
  assert.equal(buildLocalizedPath('/recipes', {}), '/en/recipes');
  assert.doesNotThrow(() => buildLocalizedPath(undefined, undefined));
  assert.equal(buildLocalizedPath(undefined, undefined), '/en');
});

/* --------------------------- canonical URLs ------------------------------- */

test('buildCanonicalUrl produces absolute locale-prefixed URLs', () => {
  assert.equal(DEFAULT_SITE_URL, 'https://cookella.example');
  assert.equal(
    buildCanonicalUrl('/recipes/pasta', 'en'),
    'https://cookella.example/en/recipes/pasta',
  );
  assert.equal(
    buildCanonicalUrl('/recipes/pasta', 'fa'),
    'https://cookella.example/fa/recipes/pasta',
  );
  assert.equal(buildCanonicalUrl('/', 'en'), 'https://cookella.example/en');
  assert.equal(buildCanonicalUrl('/', 'fa'), 'https://cookella.example/fa');
  // Existing prefix is swapped, not duplicated.
  assert.equal(
    buildCanonicalUrl('/en/recipes/pasta', 'fa'),
    'https://cookella.example/fa/recipes/pasta',
  );
  assert.equal(
    buildCanonicalUrl('/fa/recipes/pasta/', 'fa'),
    'https://cookella.example/fa/recipes/pasta',
  );
  // Absolute path requirement: every output has a scheme and host.
  for (const locale of ['en', 'fa']) {
    const url = buildCanonicalUrl('/countries/iran', locale);
    assert.match(url, /^https:\/\/[^/]+\/(en|fa)\/countries\/iran$/);
    assert.equal(new URL(url).pathname, `/${locale}/countries/iran`);
  }
});

test('buildCanonicalUrl honors baseUrl, query and trailingSlash options', () => {
  assert.equal(
    buildCanonicalUrl('/recipes', 'fa', { baseUrl: 'https://cook.example/' }),
    'https://cook.example/fa/recipes',
  );
  assert.equal(
    buildCanonicalUrl('/recipes', 'fa', { baseUrl: 'https://cook.example' }),
    'https://cook.example/fa/recipes',
  );
  assert.equal(
    buildCanonicalUrl('/recipes', 'en', { baseUrl: 'https://cook.example/base/' }),
    'https://cook.example/base/en/recipes',
  );
  assert.equal(
    buildCanonicalUrl('/recipes', 'en', { trailingSlash: true }),
    `${DEFAULT_SITE_URL}/en/recipes/`,
  );
  // Query keys are sorted and nullish values dropped for deterministic output.
  assert.equal(
    buildCanonicalUrl('/recipes', 'en', {
      query: { page: 2, sort: 'rating', q: 'soup', empty: undefined, missing: null },
    }),
    `${DEFAULT_SITE_URL}/en/recipes?page=2&q=soup&sort=rating`,
  );
  assert.equal(
    buildCanonicalUrl('/recipes', 'fa', { query: { tag: ['quick', 'vegan'] } }),
    `${DEFAULT_SITE_URL}/fa/recipes?tag=quick&tag=vegan`,
  );
  assert.equal(
    buildCanonicalUrl('/recipes', 'en', { query: new URLSearchParams('b=2&a=1') }),
    `${DEFAULT_SITE_URL}/en/recipes?a=1&b=2`,
  );
  assert.equal(
    buildCanonicalUrl('/recipes', 'en', { query: {} }),
    `${DEFAULT_SITE_URL}/en/recipes`,
  );
  // Malformed or non-HTTP base URLs fall back to the default site URL.
  for (const baseUrl of ['not a url', '', '   ', 'ftp://cook.example', 'javascript:alert(1)', null, 5]) {
    assert.equal(
      buildCanonicalUrl('/recipes', 'en', { baseUrl }),
      `${DEFAULT_SITE_URL}/en/recipes`,
    );
  }
});

test('buildCanonicalUrl falls back to the default locale for unknown input', () => {
  assert.equal(
    buildCanonicalUrl('/recipes', 'de'),
    `${DEFAULT_SITE_URL}/en/recipes`,
  );
  assert.equal(
    buildCanonicalUrl('/recipes', null),
    `${DEFAULT_SITE_URL}/en/recipes`,
  );
  assert.equal(
    buildCanonicalUrl('/recipes', Symbol('fa')),
    `${DEFAULT_SITE_URL}/en/recipes`,
  );
  assert.equal(
    buildCanonicalUrl('/recipes', {}),
    `${DEFAULT_SITE_URL}/en/recipes`,
  );
  assert.doesNotThrow(() => buildCanonicalUrl(undefined, undefined, undefined));
});

/* ------------------------------ hreflang --------------------------------- */

test('buildHreflangAlternates emits en, fa and x-default entries', () => {
  const alternates = buildHreflangAlternates('/recipes/pasta');
  assert.equal(Array.isArray(alternates), true);
  assert.deepEqual(
    alternates.map((entry) => entry.hreflang),
    ['en', 'fa', 'x-default'],
  );
  assert.equal(HREFLANG_X_DEFAULT, 'x-default');
  assert.equal(alternates.length, 3);

  for (const entry of alternates) {
    assert.match(entry.href, /^https:\/\/cookella\.example\/(en|fa)\/recipes\/pasta$/);
  }
  assert.equal(
    alternates[0].href,
    'https://cookella.example/en/recipes/pasta',
  );
  assert.equal(
    alternates[1].href,
    'https://cookella.example/fa/recipes/pasta',
  );
  // x-default points at the default-locale page.
  assert.equal(alternates[2].href, alternates[0].href);
  assert.equal(Object.isFrozen(alternates), true);

  // Every href is an absolute URL with the expected locale path.
  assert.equal(new URL(alternates[1].href).pathname, '/fa/recipes/pasta');
  assert.equal(new URL(alternates[2].href).pathname, '/en/recipes/pasta');
});

test('buildHreflangAlternates applies shared options and normalizes paths', () => {
  const alternates = buildHreflangAlternates('/en/recipes/pasta/', {
    baseUrl: 'https://cook.example/base/',
    query: { page: 2 },
    trailingSlash: true,
  });

  assert.deepEqual(alternates, [
    { hreflang: 'en', href: 'https://cook.example/base/en/recipes/pasta/?page=2' },
    { hreflang: 'fa', href: 'https://cook.example/base/fa/recipes/pasta/?page=2' },
    { hreflang: 'x-default', href: 'https://cook.example/base/en/recipes/pasta/?page=2' },
  ]);

  const rootAlternates = buildHreflangAlternates('/', { baseUrl: 'https://cook.example' });
  assert.deepEqual(rootAlternates, [
    { hreflang: 'en', href: 'https://cook.example/en' },
    { hreflang: 'fa', href: 'https://cook.example/fa' },
    { hreflang: 'x-default', href: 'https://cook.example/en' },
  ]);

  assert.doesNotThrow(() => buildHreflangAlternates(undefined, { baseUrl: null }));
  assert.equal(buildHreflangAlternates(undefined).length, 3);
});

/* ------------------------------ Intl dates ------------------------------- */

test('formatDate output differs between en and fa using Intl', () => {
  const instant = '2026-12-29T12:30:00.000Z';
  const english = formatDate(instant, 'en');
  const persian = formatDate(instant, 'fa');

  assert.equal(typeof english, 'string');
  assert.equal(typeof persian, 'string');
  assert.notEqual(english, persian);
  assert.match(english, /2026/);
  assert.match(english, /December/);
  assert.match(english, /29/);
  // Persian uses the Persian calendar and Persian digits.
  assert.match(persian, PERSIAN_DIGITS);
  assert.doesNotMatch(persian, /2026/);
  assert.doesNotMatch(persian, /December/);

  // Equivalent expectations from Intl directly keep this honest without
  // pinning exact ICU punctuation.
  assert.equal(
    english,
    new Intl.DateTimeFormat('en', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(instant)),
  );
  assert.equal(
    persian,
    new Intl.DateTimeFormat('fa', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(instant)),
  );
});

test('formatDate is deterministic in UTC and honors caller options', () => {
  // 00:30 UTC on Jan 1 is still Dec 31 in western time zones; the default
  // UTC timezone keeps SSR output stable.
  const instant = '2026-01-01T00:30:00.000Z';
  assert.match(formatDate(instant, 'en'), /January 1, 2026/);
  assert.equal(
    formatDate(instant, 'en', { timeZone: 'America/New_York' }),
    'December 31, 2025',
  );
  assert.match(
    formatDate(instant, 'en', { month: 'short' }),
    /Jan 1, 2026/,
  );
  // Accepts Date and epoch-millisecond inputs too.
  const date = new Date(instant);
  assert.equal(formatDate(date, 'en'), formatDate(date.getTime(), 'en'));
});

test('formatDateTime and formatTime differ between locales', () => {
  const instant = '2026-12-29T18:05:00.000Z';

  const englishDateTime = formatDateTime(instant, 'en');
  const persianDateTime = formatDateTime(instant, 'fa');
  assert.notEqual(englishDateTime, persianDateTime);
  assert.match(englishDateTime, /2026/);
  assert.match(persianDateTime, PERSIAN_DIGITS);

  const englishTime = formatTime(instant, 'en');
  const persianTime = formatTime(instant, 'fa');
  assert.notEqual(englishTime, persianTime);
  assert.match(englishTime, /6:05/);
  assert.match(persianTime, PERSIAN_DIGITS);
});

test('date formatters never throw and return empty string for invalid input', () => {
  for (const bad of ['not-a-date', NaN, Infinity, null, undefined, {}, [], '', Symbol('x')]) {
    assert.doesNotThrow(() => formatDate(bad, 'en'));
    assert.equal(formatDate(bad, 'en'), '');
    assert.equal(formatDateTime(bad, 'fa'), '');
    assert.equal(formatTime(bad, 'fa'), '');
  }
  assert.equal(formatDate(new Date('invalid'), 'en'), '');
  assert.equal(formatDate(Number.NaN, 'fa'), '');

  // Unknown locales fall back to English instead of throwing.
  const instant = '2026-12-29T12:00:00.000Z';
  assert.equal(formatDate(instant, 'de'), formatDate(instant, 'en'));
  assert.equal(formatDate(instant, null), formatDate(instant, 'en'));
  assert.equal(formatDate(instant, Symbol('fa')), formatDate(instant, 'en'));
  // Invalid option payloads fall back to safe defaults.
  assert.doesNotThrow(() => formatDate(instant, 'en', { timeZone: 'Not/AZone' }));
  assert.equal(formatDate(instant, 'en', { timeZone: 'Not/AZone' }), formatDate(instant, 'en'));
  assert.doesNotThrow(() => formatDate(instant, 'fa', { month: 'bogus' }));
});

/* ---------------------------- Intl numbers ------------------------------- */

test('formatNumber output differs between en and fa using Intl', () => {
  const english = formatNumber(1234.5, 'en');
  const persian = formatNumber(1234.5, 'fa');

  assert.equal(english, '1,234.5');
  assert.notEqual(english, persian);
  assert.match(persian, PERSIAN_DIGITS);
  assert.doesNotMatch(persian, /\d/);
  assert.equal(
    persian,
    new Intl.NumberFormat('fa').format(1234.5),
  );

  // Calls yield the same locale-specific grouping and decimal separators as
  // Intl itself would for other values.
  assert.equal(formatNumber(0, 'fa'), new Intl.NumberFormat('fa').format(0));
  assert.equal(formatNumber(-9876543.21, 'en'), '-9,876,543.21');
  assert.equal(
    formatNumber(1234.5, 'fa', { maximumFractionDigits: 0 }),
    new Intl.NumberFormat('fa', { maximumFractionDigits: 0 }).format(1234.5),
  );
});

test('formatNumber handles non-finite values and unknown locales safely', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.equal(formatNumber(bad, 'en'), '');
    assert.equal(formatNumber(bad, 'fa'), '');
  }
  for (const bad of [null, undefined, '12', {}, [], true]) {
    assert.doesNotThrow(() => formatNumber(bad, 'en'));
    assert.equal(formatNumber(bad, 'en'), '');
  }
  assert.equal(formatNumber(1234.5, 'de'), formatNumber(1234.5, 'en'));
  assert.equal(formatNumber(1234.5, null), formatNumber(1234.5, 'en'));
  assert.equal(formatNumber(1234.5, Symbol('fa')), formatNumber(1234.5, 'en'));
  assert.equal(formatNumber(1234.5, 'en', { style: 'currency' }), '1,234.5');
});

test('formatPercent and formatCurrency are locale-aware', () => {
  const englishPercent = formatPercent(0.25, 'en');
  const persianPercent = formatPercent(0.25, 'fa');
  assert.equal(englishPercent, '25%');
  assert.notEqual(englishPercent, persianPercent);
  assert.match(persianPercent, PERSIAN_DIGITS);

  const englishCurrency = formatCurrency(1234.5, 'en', 'USD');
  const persianCurrency = formatCurrency(1234.5, 'fa', 'USD');
  assert.equal(englishCurrency, '$1,234.50');
  assert.notEqual(englishCurrency, persianCurrency);
  assert.match(englishCurrency, /\$/);
  assert.match(persianCurrency, PERSIAN_DIGITS);

  // Currency is independent of locale: the same currency code in both locales.
  assert.equal(
    persianCurrency,
    new Intl.NumberFormat('fa', {
      style: 'currency',
      currency: 'USD',
      currencyDisplay: 'symbol',
    }).format(1234.5),
  );
  assert.match(formatCurrency(100, 'en', 'EUR'), /€/);
  assert.match(formatCurrency(100, 'fa', 'EUR'), PERSIAN_DIGITS);
  // Default currency comes from the locale registry.
  assert.match(formatCurrency(100, 'en'), /\$/);
  // Case-insensitive currency codes are normalized.
  assert.equal(formatCurrency(100, 'en', 'usd'), formatCurrency(100, 'en', 'USD'));

  // Malformed currency codes fall back to the locale default currency
  // instead of throwing, and missing codes do the same.
  assert.doesNotThrow(() => formatCurrency(100, 'en', 'NOTACURRENCY'));
  assert.doesNotThrow(() => formatCurrency(100, 'fa', '12$'));
  assert.equal(formatCurrency(100, 'en', 'not-a-currency'), formatCurrency(100, 'en'));
  assert.equal(formatCurrency(100, 'en', 'XX'), formatCurrency(100, 'en', 'USD'));
  assert.equal(formatCurrency(100, 'fa', ''), formatCurrency(100, 'fa'));
  // Well-formed three-letter codes are passed through to Intl unchanged.
  assert.equal(
    formatCurrency(100, 'en', 'ZZZ'),
    new Intl.NumberFormat('en', {
      style: 'currency',
      currency: 'ZZZ',
      currencyDisplay: 'symbol',
    }).format(100),
  );
  assert.match(formatCurrency(100, 'fa', 'ZZZ'), PERSIAN_DIGITS);
  assert.equal(formatCurrency(NaN, 'en', 'USD'), '');
  assert.equal(formatCurrency(100, 'unknown', 'USD'), formatCurrency(100, 'en', 'USD'));
});

test('formatUnit is locale-aware and maps common cooking abbreviations', () => {
  const english = formatUnit(2, 'en', 'kilogram');
  const persian = formatUnit(2, 'fa', 'kilogram');

  assert.equal(english, '2 kilograms');
  assert.equal(persian, '۲ کیلوگرم');
  assert.notEqual(english, persian);
  assert.match(persian, PERSIAN_DIGITS);

  assert.equal(formatUnit(500, 'en', 'g'), formatUnit(500, 'en', 'gram'));
  assert.equal(formatUnit(500, 'fa', 'g'), formatUnit(500, 'fa', 'gram'));
  assert.equal(formatUnit(1.5, 'en', 'l'), formatUnit(1.5, 'en', 'liter'));
  assert.equal(formatUnit(2, 'en', 'tbsp'), formatUnit(2, 'en', 'tablespoon'));
  assert.equal(formatUnit(2, 'fa', 'tsp'), formatUnit(2, 'fa', 'teaspoon'));
  assert.equal(formatUnit(30, 'en', 'min'), formatUnit(30, 'en', 'minute'));
  assert.equal(formatUnit(30, 'fa', 'min'), formatUnit(30, 'fa', 'minute'));
  assert.equal(formatUnit(1, 'en', 'hr'), formatUnit(1, 'en', 'hour'));
  assert.equal(formatUnit(2, 'en', 'kilogram', { unitDisplay: 'short' }), '2 kg');
  assert.notEqual(
    formatUnit(250, 'en', 'milliliter'),
    formatUnit(250, 'fa', 'milliliter'),
  );

  // Unrecognized units and bad values never throw.
  assert.doesNotThrow(() => formatUnit(2, 'en', 'not-a-unit'));
  assert.equal(formatUnit(2, 'en', 'not-a-unit'), formatNumber(2, 'en'));
  assert.equal(formatUnit(2, 'fa', 'not-a-unit'), formatNumber(2, 'fa'));
  assert.equal(formatUnit(NaN, 'en', 'kg'), '');
  assert.equal(formatUnit(2, 'en', ''), formatNumber(2, 'en'));
  assert.equal(formatUnit(2, 'de', 'kg'), formatUnit(2, 'en', 'kg'));
  assert.equal(formatUnit(2, null, 'kg'), formatUnit(2, 'en', 'kg'));
});

test('formatList and formatRelativeTime are locale-aware and safe', () => {
  const englishList = formatList(['bread', 'cheese', 'olives'], 'en');
  const persianList = formatList(['bread', 'cheese', 'olives'], 'fa');
  assert.equal(englishList, 'bread, cheese, and olives');
  assert.notEqual(englishList, persianList);
  assert.match(persianList, /و/);
  assert.equal(formatList([], 'en'), '');
  assert.equal(formatList(['only'], 'fa'), 'only');
  assert.equal(formatList(null, 'en'), '');
  assert.equal(formatList(['bread', 42, null], 'en'), 'bread');
  assert.equal(formatList(['bread', 'cheese'], 'de'), formatList(['bread', 'cheese'], 'en'));

  const englishRelative = formatRelativeTime(-2, 'day', 'en');
  const persianRelative = formatRelativeTime(-2, 'day', 'fa');
  assert.equal(englishRelative, '2 days ago');
  assert.notEqual(englishRelative, persianRelative);
  // Default `numeric: 'auto'` may use words ("پریروز" = the day before
  // yesterday); explicit `numeric: 'always'` yields localized digits.
  assert.equal(persianRelative, 'پریروز');
  assert.match(
    formatRelativeTime(-2, 'day', 'fa', { numeric: 'always' }),
    PERSIAN_DIGITS,
  );
  assert.match(
    formatRelativeTime(-3, 'day', 'en', { numeric: 'always' }),
    /3 days ago/,
  );
  assert.equal(formatRelativeTime(-5, 'min', 'en'), formatRelativeTime(-5, 'minute', 'en'));
  for (const bad of [NaN, Infinity, '2', null, undefined, {}]) {
    assert.doesNotThrow(() => formatRelativeTime(bad, 'day', 'en'));
    assert.equal(formatRelativeTime(bad, 'day', 'en'), '');
  }
  assert.equal(formatRelativeTime(-1, 'not-a-unit', 'en'), '');
  assert.equal(formatRelativeTime(-1, 'day', 'de'), formatRelativeTime(-1, 'day', 'en'));
});

/* --------------------- no third-party formatting deps --------------------- */

test('package.json declares no third-party formatting dependency', () => {
  const packageJson = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );

  const forbiddenName = /(^|\/)(moment|dayjs|date-fns|luxon|numeral|globalize|spacetime|timeago\.js|jalaali-js|persian-date|intl-messageformat|react-intl|@formatjs\/|@js-temporal\/|@internationalized\/)/i;
  const forbiddenSubstring = /(date[-_]?fns|dayjs|moment|luxon|numeral|globalize|formatjs|intl-messageformat|react-intl|persian-date|jalaali)/i;

  for (const section of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    const entries = packageJson[section] ?? {};
    for (const name of Object.keys(entries)) {
      assert.doesNotMatch(name, forbiddenSubstring, `${section}.${name} is a formatting library`);
      assert.doesNotMatch(name, forbiddenName, `${section}.${name} is a formatting library`);
    }
  }
});

test('locale module uses Intl only and imports no third-party package', () => {
  const source = readFileSync(
    new URL('../src/server/i18n/locale.ts', import.meta.url),
    'utf8',
  );

  // No module imports or CommonJS requires at all: formatting is pure Intl.
  assert.doesNotMatch(source, /^\s*import\b/m);
  assert.doesNotMatch(source, /\brequire\s*\(/);
  assert.doesNotMatch(source, /\bfrom\s+['"]/);
  // Built-in Intl constructors are actually used for each formatting family.
  for (const ctor of [
    'Intl.DateTimeFormat',
    'Intl.NumberFormat',
    'Intl.ListFormat',
    'Intl.RelativeTimeFormat',
  ]) {
    assert.match(source, new RegExp(`new ${ctor}\\(`), `expected ${ctor} usage`);
  }
});
