import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DEFAULT_LOCALE,
  LOCALE_COOKIE_NAME,
  LOCALE_COOKIE_NAMES,
  ROOT_REDIRECT_STATUS,
  SUPPORTED_LOCALES,
  buildLocaleRedirectTarget,
  decideLocale,
  extractCookieLocale,
  negotiateRootRedirect,
  parseAcceptLanguage,
  parseAcceptLanguageRanges,
} from '../src/server/i18n/negotiation.ts';

const ROOT_PAGE_URL = new URL('../src/app/page.tsx', import.meta.url);
const NEGOTIATION_URL = new URL('../src/server/i18n/negotiation.ts', import.meta.url);

/* ------------------------- stored cookie preference ----------------------- */

test('decideLocale returns fa for a stored fa cookie preference', () => {
  assert.equal(decideLocale({ cookieLocale: 'fa' }), 'fa');
  assert.equal(decideLocale({ cookieLocale: 'fa', acceptLanguage: 'en-US,en;q=0.9' }), 'fa');
  assert.equal(decideLocale({ cookieLocale: 'fa-IR' }), 'fa');
  assert.equal(decideLocale({ cookieLocale: 'FA' }), 'fa');
  assert.equal(decideLocale({ cookieHeader: `${LOCALE_COOKIE_NAME}=fa` }), 'fa');
});

test('decideLocale returns en for a stored en cookie preference', () => {
  assert.equal(decideLocale({ cookieLocale: 'en' }), 'en');
  assert.equal(decideLocale({ cookieLocale: 'en', acceptLanguage: 'fa-IR,fa;q=0.9' }), 'en');
  assert.equal(decideLocale({ cookieLocale: 'en-US' }), 'en');
  assert.equal(decideLocale({ cookieHeader: `${LOCALE_COOKIE_NAME}=en` }), 'en');
});

test('decideLocale falls back to the default locale for unknown or missing input', () => {
  for (const input of [
    undefined,
    null,
    {},
    { cookieLocale: undefined, acceptLanguage: undefined },
    { cookieLocale: '' },
    { cookieLocale: 'de' },
    { cookieLocale: 'xx-YY' },
    { cookieLocale: 'klingon' },
    { cookieLocale: 42 },
    { cookieLocale: {} },
    { cookieLocale: ['fa'] },
    { cookieLocale: 'fa; Path=/; HttpOnly=1' },
    { cookieLocale: 'theme=dark; other=fa' },
  ]) {
    assert.equal(decideLocale(input), DEFAULT_LOCALE, `input: ${JSON.stringify(input)}`);
  }
  assert.equal(DEFAULT_LOCALE, 'en');
});

test('decideLocale treats a single cookie value or raw Cookie header correctly', () => {
  assert.equal(
    decideLocale(`theme=dark; ${LOCALE_COOKIE_NAME}=fa; other=1`),
    'fa',
  );
  assert.equal(
    decideLocale('theme=dark; locale=en; cookella_locale=fa'),
    'fa',
    'primary preference cookie wins over aliases',
  );
  assert.equal(decideLocale('locale=fa'), 'fa');
  assert.equal(decideLocale('lang=fa'), 'fa');
  assert.equal(decideLocale('theme=fa'), 'en', 'unrelated cookies do not set locale');
  assert.equal(decideLocale('cookella_locale=%66%61'), 'fa', 'percent-encoded fa');
  assert.equal(decideLocale('cookella_locale="fa"'), 'fa', 'quoted cookie value');
  assert.equal(decideLocale('cookella_locale=fa', 'en-US'), 'fa');
  assert.equal(decideLocale('cookella_locale=de', 'fa-IR'), 'fa', 'invalid cookie falls through');
});

test('extractCookieLocale handles singletons, headers and untrusted values', () => {
  assert.equal(extractCookieLocale('fa'), 'fa');
  assert.equal(extractCookieLocale('fa-IR'), 'fa');
  assert.equal(extractCookieLocale('en'), 'en');
  assert.equal(extractCookieLocale('de'), null);
  assert.equal(extractCookieLocale(''), null);
  assert.equal(extractCookieLocale(null), null);
  assert.equal(extractCookieLocale(undefined), null);
  assert.equal(extractCookieLocale(7), null);
  assert.equal(extractCookieLocale({}), null);
  assert.equal(extractCookieLocale(`${LOCALE_COOKIE_NAME}=fa; x=y`), 'fa');
  assert.deepEqual([...LOCALE_COOKIE_NAMES], [LOCALE_COOKIE_NAME, 'locale', 'lang']);
});

/* --------------------------- Accept-Language ----------------------------- */

test('parseAcceptLanguage selects among supported locales and ignores unsupported ones', () => {
  assert.deepEqual(parseAcceptLanguage('fa'), ['fa']);
  assert.deepEqual(parseAcceptLanguage('en'), ['en']);
  assert.deepEqual(parseAcceptLanguage('fa-IR,fa;q=0.9,en-US;q=0.8'), ['fa', 'en']);
  assert.deepEqual(parseAcceptLanguage('de-DE,fr;q=0.9,fa;q=0.8,en;q=0.7'), ['fa', 'en']);
  assert.deepEqual(parseAcceptLanguage('ar,de,es,fa;q=0.5'), ['fa']);
  assert.deepEqual(parseAcceptLanguage('de,fr,es'), [], 'all unsupported -> none');
  assert.deepEqual(parseAcceptLanguage('*'), [], 'wildcard is not a concrete locale');
  assert.deepEqual(parseAcceptLanguage('en;q=0,fa;q=0.5'), ['fa'], 'q=0 excludes');
  assert.deepEqual(parseAcceptLanguage('EN-us, FA'), ['en', 'fa'], 'case-insensitive');
  assert.deepEqual(parseAcceptLanguage('fa_IR'), ['fa']);
  assert.deepEqual(parseAcceptLanguage('faq,persian,english'), []);
});

test('parseAcceptLanguage orders supported locales by quality and preserves ties', () => {
  assert.deepEqual(parseAcceptLanguage('en;q=0.5,fa;q=0.9'), ['fa', 'en']);
  assert.deepEqual(parseAcceptLanguage('en;q=0.8,fa;q=0.8'), ['en', 'fa']);
  assert.deepEqual(parseAcceptLanguage('fa;q=0.8,en;q=0.8'), ['fa', 'en']);
  assert.deepEqual(parseAcceptLanguage('fa;q=0.2,de;q=0.9,en;q=0.5'), ['en', 'fa']);
  // Duplicate language entries keep the first (highest weighted) occurrence.
  assert.deepEqual(parseAcceptLanguage('fa;q=0.9,en;q=0.8,fa;q=0.3'), ['fa', 'en']);
  // Weights above 1 or malformed weights are treated as unacceptable.
  assert.deepEqual(parseAcceptLanguage('fa;q=2,en;q=0.4'), ['en']);
  assert.deepEqual(parseAcceptLanguage('fa;q=abc,en;q=0.4'), ['en']);
});

test('parseAcceptLanguage is total over untrusted input', () => {
  for (const bad of [undefined, null, '', '   ', ',,,', ';;;;', 42, {}, [], true, Symbol('x')]) {
    assert.doesNotThrow(() => parseAcceptLanguage(bad));
    assert.deepEqual(parseAcceptLanguage(bad), []);
  }
  assert.doesNotThrow(() => parseAcceptLanguageRanges('en;q=,fa'));
  assert.deepEqual(parseAcceptLanguage('en;q=,fa'), ['fa']);
  assert.deepEqual(parseAcceptLanguage('en;q=;fa'), [], 'extra ;params are not new ranges');
});

test('decideLocale uses Accept-Language when no supported cookie is stored', () => {
  assert.equal(decideLocale({ acceptLanguage: 'fa-IR,fa;q=0.9,en;q=0.8' }), 'fa');
  assert.equal(decideLocale({ acceptLanguage: 'de-DE,de;q=0.9,en;q=0.8' }), 'en');
  assert.equal(decideLocale({ acceptLanguage: 'de-DE,de;q=0.9,fa;q=0.8' }), 'fa');
  assert.equal(decideLocale({ acceptLanguage: 'de,fr,es' }), DEFAULT_LOCALE);
  assert.equal(decideLocale({ acceptLanguage: '' }), DEFAULT_LOCALE);
  assert.equal(decideLocale(undefined, 'fa, en;q=0.5'), 'fa');
  assert.equal(decideLocale({ cookieLocale: 'unknown', acceptLanguage: 'fa' }), 'fa');
});

/* -------------------------- redirect target ------------------------------ */

test('redirect target always begins with a supported locale prefix', () => {
  const inputs = [
    undefined,
    null,
    'en',
    'fa',
    'fa-IR',
    'en-US',
    'de',
    'xx',
    '',
    '   ',
    '../fa',
    '/admin',
    'https://evil.example/fa',
    'fa/../admin',
    '<script>',
    'fa"; DROP TABLE users;--',
    42,
    {},
    [],
    Symbol('fa'),
    new URL('https://cookella.example/'),
  ];

  for (const input of inputs) {
    const target = buildLocaleRedirectTarget(input);
    const prefix = target.split('/')[1];
    assert.equal(target.startsWith('/'), true, `target ${target} must be root-relative`);
    assert.equal(target.includes('..'), false);
    assert.equal(
      (SUPPORTED_LOCALES).includes(prefix),
      true,
      `target ${target} for ${String(input)} must start with a supported locale`,
    );
    assert.match(target, /^\/(en|fa)$/);
  }

  for (const header of [undefined, '', 'de', 'fa', 'en;q=0.2,fa;q=0.9', 'xx, yy;q=0.5', '*']) {
    for (const cookie of [undefined, '', 'de', 'en', 'fa', 'locale=fa']) {
      const decision = negotiateRootRedirect({
        cookieLocale: cookie,
        acceptLanguage: header,
      });
      assert.equal(decision.status, ROOT_REDIRECT_STATUS);
      assert.equal((SUPPORTED_LOCALES).includes(decision.locale), true);
      assert.match(decision.target, /^\/(en|fa)$/);
      assert.equal(decision.target, `/${decision.locale}`);
    }
  }
  assert.equal(buildLocaleRedirectTarget('fa'), '/fa');
  assert.equal(buildLocaleRedirectTarget('en'), '/en');
  assert.equal(buildLocaleRedirectTarget('de'), '/en');
  assert.equal(buildLocaleRedirectTarget(undefined), '/en');
});

test('decideLocale accepts an explicit supported defaultLocale', () => {
  assert.equal(decideLocale({ defaultLocale: 'fa' }), 'fa');
  assert.equal(decideLocale({ acceptLanguage: 'de', defaultLocale: 'fa' }), 'fa');
  assert.equal(decideLocale({ cookieLocale: 'en', defaultLocale: 'fa' }), 'en');
  assert.equal(decideLocale({ defaultLocale: 'de' }), 'en');
});

/* --------------------------- source isolation ---------------------------- */

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

test('root page module imports no repository or database module', () => {
  const raw = readFileSync(ROOT_PAGE_URL, 'utf8');
  const source = stripComments(raw);

  const importPattern = /(?:^|\n)\s*import[\s\S]*?from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  const specifiers = [];
  for (const match of source.matchAll(importPattern)) {
    specifiers.push(match[1] ?? match[2]);
  }

  assert.equal(specifiers.length > 0, true, 'root page must have imports');
  const forbidden = /(repositor|sqlite|database|\/db\/|\bdb\b|migrator|drizzle|prisma|kysely|typeorm|sequelize|mongoose|connection)/i;

  for (const specifier of specifiers) {
    assert.doesNotMatch(
      specifier,
      forbidden,
      `root page must not import repository/database module: ${specifier}`,
    );
    if (specifier.startsWith('.')) {
      assert.match(
        specifier,
        /server\/i18n\/negotiation(?:\.ts)?$/,
        `root page may only import the pure negotiation helpers locally: ${specifier}`,
      );
    }
  }

  assert.doesNotMatch(source, /\bnode:sqlite\b/);
  assert.doesNotMatch(source, /\bDatabaseSync\b/);
  assert.doesNotMatch(source, /\b(?:SELECT|INSERT|UPDATE|DELETE)\b[\s\S]*?\bFROM\b/i);

  // It must actually use cookie + Accept-Language negotiation and redirect.
  assert.match(source, /decideLocale\s*\(/);
  assert.match(source, /LOCALE_COOKIE_NAME/);
  assert.match(source, /accept-language/i);
  assert.match(source, /buildLocaleRedirectTarget\s*\(/);
  assert.match(source, /\bredirect\s*\(/);
});

test('negotiator module itself has no repository, database or I/O dependency', () => {
  const source = stripComments(readFileSync(NEGOTIATION_URL, 'utf8'));
  const importPattern = /(?:^|\n)\s*import[\s\S]*?from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  const specifiers = [];
  for (const match of source.matchAll(importPattern)) {
    specifiers.push(match[1] ?? match[2]);
  }
  for (const specifier of specifiers) {
    assert.equal(
      specifier === './locale.ts' || specifier === './locale',
      true,
      `unexpected negotiator import: ${specifier}`,
    );
  }
  assert.doesNotMatch(source, /node:(?:sqlite|fs|net|http|https|child_process)/);
  assert.doesNotMatch(source, /\bfetch\s*\(/);
});
