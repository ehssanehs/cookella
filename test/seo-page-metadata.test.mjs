/**
 * Tests for the per-locale SEO page metadata builder
 * (src/server/domain/seo/metadata.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  SEO_DESCRIPTION_MAX_LENGTH,
  SEO_SITE_NAME,
  buildHreflangAlternates,
  buildPageMetadata,
  cleanSeoText,
  normalizeSiteBaseUrl,
  renderHeadTags,
  resolveSeoImageUrl,
  truncateSeoText,
} from '../src/server/domain/seo/index.ts';

const SITE = 'https://cookella.example';

test('titles and descriptions are cleaned per locale and descriptions are bounded', () => {
  const en = buildPageMetadata({
    path: '/recipes/ghormeh-sabzi',
    locale: 'en',
    title: '  Ghormeh\n\tSabzi   Recipe ',
    description: '  A   herby\nPersian stew with lamb, kidney beans and dried limes.  ',
  });
  assert.equal(en.locale, 'en');
  assert.equal(en.lang, 'en');
  assert.equal(en.direction, 'ltr');
  assert.equal(en.title, 'Ghormeh Sabzi Recipe');
  assert.equal(
    en.description,
    'A herby Persian stew with lamb, kidney beans and dried limes.',
  );

  const fa = buildPageMetadata({
    path: '/recipes/ghormeh-sabzi',
    locale: 'fa',
    title: 'قورمه سبزی | دستورپخت کوکلا',
    description: 'دستورپخت گام‌به‌گام قورمه سبزی خوشمزه برای چهار نفر.',
  });
  assert.equal(fa.locale, 'fa');
  assert.equal(fa.lang, 'fa');
  assert.equal(fa.direction, 'rtl');
  assert.equal(fa.title, 'قورمه سبزی | دستورپخت کوکلا');
  assert.equal(
    fa.description,
    'دستورپخت گام‌به‌گام قورمه سبزی خوشمزه برای چهار نفر.',
  );

  // Unknown locales fall back to English and ltr.
  const fallback = buildPageMetadata({
    path: '/recipes/soup',
    locale: 'de',
    title: 'Soup',
    description: 'Warm soup.',
  });
  assert.equal(fallback.locale, 'en');
  assert.equal(fallback.direction, 'ltr');

  // Long descriptions are truncated at a word boundary to <= 160 code points.
  const longDescription = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
  const bounded = buildPageMetadata({
    path: '/recipes/soup',
    locale: 'en',
    title: 'Soup',
    description: longDescription,
  });
  assert.ok(Array.from(bounded.description).length <= SEO_DESCRIPTION_MAX_LENGTH);
  assert.ok(bounded.description.endsWith('…'));
  assert.ok(!bounded.description.endsWith(' …'));
  assert.ok(longDescription.startsWith(bounded.description.slice(0, -1)));

  // Truncation can be disabled, and text helpers handle non-strings.
  const unbounded = buildPageMetadata({
    path: '/recipes/soup',
    locale: 'en',
    title: 'Soup',
    description: longDescription,
    maxDescriptionLength: 0,
  });
  assert.equal(unbounded.description, longDescription);
  assert.equal(cleanSeoText(null), '');
  assert.equal(cleanSeoText(42), '');
  assert.equal(truncateSeoText('short', 10), 'short');
  assert.equal(Array.from(truncateSeoText('abcdefghij', 5)).length, 5);
  assert.equal(truncateSeoText('abcdefghij', 5), 'abcd…');
  assert.equal(truncateSeoText('hello world again', 12), 'hello world…');
});

test('canonical URLs are self-referencing and locale-prefixed', () => {
  const en = buildPageMetadata({
    path: '/recipes/ghormeh-sabzi',
    locale: 'en',
    title: 'Ghormeh Sabzi Recipe',
    description: 'A classic Persian herb stew.',
  });
  assert.equal(en.canonical, `${SITE}/en/recipes/ghormeh-sabzi`);
  assert.equal(en.canonicalUrl, en.canonical);

  // A path that already carries a locale prefix is re-prefixed, not stacked.
  const fa = buildPageMetadata({
    path: '/en/recipes/ghormeh-sabzi',
    locale: 'fa',
    title: 'قورمه سبزی',
    description: 'خورش سبزی‌دار ایرانی.',
  });
  assert.equal(fa.canonical, `${SITE}/fa/recipes/ghormeh-sabzi`);

  const home = buildPageMetadata({
    path: '/',
    locale: 'fa',
    title: 'کوکلا',
    description: 'دستورپخت از سراسر جهان.',
  });
  assert.equal(home.canonical, `${SITE}/fa`);

  // Stray query/hash on the input path are stripped.
  const dirty = buildPageMetadata({
    path: '/categories/stews?sort=new#top',
    locale: 'en',
    title: 'Stews',
    description: 'Stew recipes.',
  });
  assert.equal(dirty.canonical, `${SITE}/en/categories/stews`);

  // Custom base URL with trailing slash is normalized.
  const custom = buildPageMetadata({
    path: '/countries/iran',
    locale: 'en',
    title: 'Iranian recipes',
    description: 'Persian cuisine.',
    baseUrl: 'https://cooking.test/',
    siteName: 'Cooking Test',
  });
  assert.equal(custom.canonical, 'https://cooking.test/en/countries/iran');
  assert.equal(custom.siteName, 'Cooking Test');
  assert.equal(custom.openGraph.siteName, 'Cooking Test');
  assert.equal(normalizeSiteBaseUrl('not a url'), SITE);
  assert.equal(normalizeSiteBaseUrl('ftp://files.test'), SITE);
  assert.equal(normalizeSiteBaseUrl('https://cooking.test/base/'), 'https://cooking.test/base');
  assert.equal(
    buildPageMetadata({
      path: '/about',
      locale: 'en',
      title: 'About',
      description: 'About Cookella.',
      baseUrl: 'https://cooking.test/base/',
    }).canonical,
    'https://cooking.test/base/en/about',
  );
});

test('hreflang emits en, fa and x-default for a representative page path', () => {
  const meta = buildPageMetadata({
    path: '/recipes/ghormeh-sabzi',
    locale: 'en',
    title: 'Ghormeh Sabzi Recipe',
    description: 'A classic Persian herb stew.',
  });
  assert.deepEqual(meta.hreflang, [
    { hreflang: 'en', href: `${SITE}/en/recipes/ghormeh-sabzi` },
    { hreflang: 'fa', href: `${SITE}/fa/recipes/ghormeh-sabzi` },
    { hreflang: 'x-default', href: `${SITE}/en/recipes/ghormeh-sabzi` },
  ]);
  assert.deepEqual(meta.alternates, {
    canonical: `${SITE}/en/recipes/ghormeh-sabzi`,
    languages: {
      en: `${SITE}/en/recipes/ghormeh-sabzi`,
      fa: `${SITE}/fa/recipes/ghormeh-sabzi`,
      'x-default': `${SITE}/en/recipes/ghormeh-sabzi`,
    },
  });

  // The same alternates are emitted from the Persian page (self-referencing fa).
  const fa = buildPageMetadata({
    path: '/recipes/ghormeh-sabzi',
    locale: 'fa',
    title: 'قورمه سبزی',
    description: 'خورش سنتی ایرانی.',
  });
  assert.deepEqual(fa.hreflang.map((entry) => entry.hreflang), ['en', 'fa', 'x-default']);
  assert.equal(fa.hreflang[1].href, `${SITE}/fa/recipes/ghormeh-sabzi`);
  assert.equal(fa.canonical, `${SITE}/fa/recipes/ghormeh-sabzi`);

  // Standalone helper: string path and localized-slug overrides.
  assert.deepEqual(
    buildHreflangAlternates('/categories/stews', { baseUrl: 'https://cooking.test' }).map(
      (entry) => [entry.hreflang, entry.href],
    ),
    [
      ['en', 'https://cooking.test/en/categories/stews'],
      ['fa', 'https://cooking.test/fa/categories/stews'],
      ['x-default', 'https://cooking.test/en/categories/stews'],
    ],
  );

  const localized = buildPageMetadata({
    path: '/recipes/ghormeh-sabzi',
    locale: 'fa',
    title: 'قورمه سبزی',
    description: 'خورش سنتی ایرانی.',
    alternatePaths: { en: '/recipes/ghormeh-sabzi', fa: '/recipes/ghormeh-sabzi-fa' },
  });
  assert.deepEqual(localized.hreflang, [
    { hreflang: 'en', href: `${SITE}/en/recipes/ghormeh-sabzi` },
    { hreflang: 'fa', href: `${SITE}/fa/recipes/ghormeh-sabzi-fa` },
    { hreflang: 'x-default', href: `${SITE}/en/recipes/ghormeh-sabzi` },
  ]);
  assert.equal(localized.canonical, `${SITE}/fa/recipes/ghormeh-sabzi-fa`);

  // One-sided overrides fall back to the base path for the missing locale.
  const oneSided = buildPageMetadata({
    path: '/countries/iran',
    locale: 'en',
    title: 'Iran',
    description: 'Iranian cuisine.',
    alternatePaths: { fa: '/countries/iran-fa' },
  });
  assert.deepEqual(oneSided.hreflang, [
    { hreflang: 'en', href: `${SITE}/en/countries/iran` },
    { hreflang: 'fa', href: `${SITE}/fa/countries/iran-fa` },
    { hreflang: 'x-default', href: `${SITE}/en/countries/iran` },
  ]);
});

test('Open Graph, Twitter, robots and social images are emitted correctly', () => {
  const meta = buildPageMetadata({
    path: '/recipes/ghormeh-sabzi',
    locale: 'en',
    title: 'Ghormeh Sabzi Recipe',
    description: 'A classic Persian herb stew with lamb and dried limes.',
    type: 'recipe',
    image: {
      url: '/images/recipes/ghormeh-sabzi.jpg',
      alt: 'A bowl of Ghormeh Sabzi',
      width: 1200,
      height: 800,
      type: 'image/jpeg',
    },
    keywords: [' ghormeh sabzi ', 'Persian', 'Persian', '  ', 'stew'],
    publishedTime: '2026-01-10T08:00:00Z',
    modifiedTime: '2026-02-15T09:30:00Z',
    authors: ['Sara Ahmadi', 'Sara Ahmadi', '  '],
  });

  assert.equal(meta.ogType, 'article');
  assert.deepEqual(meta.keywords, ['ghormeh sabzi', 'Persian', 'stew']);

  assert.deepEqual(meta.openGraph, {
    type: 'article',
    title: 'Ghormeh Sabzi Recipe',
    description: 'A classic Persian herb stew with lamb and dried limes.',
    url: `${SITE}/en/recipes/ghormeh-sabzi`,
    siteName: SEO_SITE_NAME,
    locale: 'en_US',
    localeAlternates: ['fa_IR'],
    image: {
      url: `${SITE}/images/recipes/ghormeh-sabzi.jpg`,
      alt: 'A bowl of Ghormeh Sabzi',
      width: 1200,
      height: 800,
      type: 'image/jpeg',
    },
    images: [
      {
        url: `${SITE}/images/recipes/ghormeh-sabzi.jpg`,
        alt: 'A bowl of Ghormeh Sabzi',
        width: 1200,
        height: 800,
        type: 'image/jpeg',
      },
    ],
    publishedTime: '2026-01-10T08:00:00.000Z',
    modifiedTime: '2026-02-15T09:30:00.000Z',
    authors: ['Sara Ahmadi'],
  });

  assert.equal(meta.twitter.card, 'summary_large_image');
  assert.equal(meta.twitter.title, 'Ghormeh Sabzi Recipe');
  assert.equal(meta.twitter.image.url, `${SITE}/images/recipes/ghormeh-sabzi.jpg`);
  assert.equal(meta.twitter.imageAlt, 'A bowl of Ghormeh Sabzi');
  assert.equal(meta.robots.content, 'index, follow');
  assert.equal(meta.noindex, false);

  // Persian page uses fa_IR and the alternate is en_US.
  const fa = buildPageMetadata({
    path: '/recipes/ghormeh-sabzi',
    locale: 'fa',
    title: 'قورمه سبزی',
    description: 'خورش سنتی ایرانی.',
    image: 'https://cdn.cookella.example/og/ghormeh.png',
  });
  assert.equal(fa.openGraph.locale, 'fa_IR');
  assert.deepEqual(fa.openGraph.localeAlternates, ['en_US']);
  assert.equal(fa.twitter.card, 'summary_large_image');

  // Without an image the card degrades to summary and no image is fabricated.
  const plain = buildPageMetadata({
    path: '/about',
    locale: 'en',
    title: 'About',
    description: 'About Cookella.',
    image: 'javascript:alert(1)',
  });
  assert.equal(plain.openGraph.image, null);
  assert.equal(plain.twitter.card, 'summary');
  assert.equal(plain.twitter.image, null);
  assert.equal(plain.ogType, 'website');
  assert.equal(plain.openGraph.publishedTime, null);
  assert.equal(plain.openGraph.modifiedTime, null);
  assert.deepEqual(plain.openGraph.authors, []);

  // Image URL validation.
  assert.equal(resolveSeoImageUrl('/images/a.png'), `${SITE}/images/a.png`);
  assert.equal(resolveSeoImageUrl('https://cdn.test/a.png'), 'https://cdn.test/a.png');
  assert.equal(resolveSeoImageUrl('//evil.test/a.png'), null);
  assert.equal(resolveSeoImageUrl('/images/../secret.png'), null);
  assert.equal(resolveSeoImageUrl('data:image/png;base64,AAAA'), null);
  assert.equal(resolveSeoImageUrl('javascript:alert(1)'), null);
  assert.equal(resolveSeoImageUrl('not a url'), null);
  assert.equal(resolveSeoImageUrl(42), null);

  // Multiple images are kept in order and de-duplicated; alt falls back to title.
  const gallery = buildPageMetadata({
    path: '/recipes/soup',
    locale: 'en',
    title: 'Soup',
    description: 'Soup.',
    image: ['/images/soup-1.png', '/images/soup-2.png', '/images/soup-1.png', ''],
    maxDescriptionLength: 0,
  });
  assert.deepEqual(
    gallery.openGraph.images.map((image) => image.url),
    [`${SITE}/images/soup-1.png`, `${SITE}/images/soup-2.png`],
  );
  assert.equal(gallery.openGraph.images[0].alt, 'Soup');

  // Robots directives.
  const noindex = buildPageMetadata({
    path: '/search',
    locale: 'en',
    title: 'Search',
    description: 'Search recipes.',
    noindex: true,
  });
  assert.equal(noindex.robots.content, 'noindex, follow');
  assert.deepEqual(noindex.robots, { index: false, follow: true, content: 'noindex, follow' });

  const neither = buildPageMetadata({
    path: '/preview/123',
    locale: 'fa',
    title: 'پیش‌نمایش',
    description: 'پیش‌نمایش دستورپخت.',
    noindex: true,
    nofollow: true,
  });
  assert.equal(neither.robots.content, 'noindex, nofollow');
});

test('paginated lists emit canonical, prev and next relations', () => {
  const base = {
    path: '/recipes',
    locale: 'en',
    title: 'All recipes',
    description: 'Browse every recipe.',
    pagination: undefined,
  };

  // Page 1: canonical has no page parameter, prev is absent, next is page 2.
  const page1 = buildPageMetadata({
    ...base,
    pagination: { page: 1, pageSize: 12, totalItems: 30 },
  });
  assert.equal(page1.canonical, `${SITE}/en/recipes`);
  assert.equal(page1.prev, null);
  assert.equal(page1.prevUrl, null);
  assert.equal(page1.next, `${SITE}/en/recipes?page=2`);
  assert.equal(page1.nextUrl, page1.next);
  assert.deepEqual(page1.pagination, {
    page: 1,
    pageSize: 12,
    totalItems: 30,
    totalPages: 3,
    isFirstPage: true,
    isLastPage: false,
    canonicalUrl: `${SITE}/en/recipes`,
    prevUrl: null,
    nextUrl: `${SITE}/en/recipes?page=2`,
  });

  // Middle page: self-canonical with ?page=2, prev points to page 1 without param.
  const page2 = buildPageMetadata({
    ...base,
    pagination: { page: 2, pageSize: 12, totalItems: 30 },
  });
  assert.equal(page2.canonical, `${SITE}/en/recipes?page=2`);
  assert.equal(page2.prev, `${SITE}/en/recipes`);
  assert.equal(page2.next, `${SITE}/en/recipes?page=3`);
  assert.equal(page2.pagination.isFirstPage, false);
  assert.equal(page2.pagination.isLastPage, false);

  // Last page: prev exists, next is absent.
  const page3 = buildPageMetadata({
    ...base,
    pagination: { page: 3, pageSize: 12, totalItems: 30 },
  });
  assert.equal(page3.canonical, `${SITE}/en/recipes?page=3`);
  assert.equal(page3.prev, `${SITE}/en/recipes?page=2`);
  assert.equal(page3.next, null);
  assert.equal(page3.nextUrl, null);
  assert.equal(page3.pagination.isLastPage, true);

  // Explicit totalPages, single page, and invalid page input.
  const single = buildPageMetadata({
    ...base,
    pagination: { page: 1, totalPages: 1 },
  });
  assert.equal(single.next, null);
  assert.equal(single.pagination.isLastPage, true);

  const coerced = buildPageMetadata({
    ...base,
    pagination: { page: -4, totalPages: 2 },
  });
  assert.equal(coerced.pagination.page, 1);
  assert.equal(coerced.canonical, `${SITE}/en/recipes`);
  assert.equal(coerced.next, `${SITE}/en/recipes?page=2`);

  // Without pagination input no prev/next is emitted.
  const unpaginated = buildPageMetadata(base);
  assert.equal(unpaginated.pagination, null);
  assert.equal(unpaginated.prev, null);
  assert.equal(unpaginated.next, null);
  assert.equal(unpaginated.canonical, `${SITE}/en/recipes`);

  // Filter query parameters are preserved on canonical and neighbours; a
  // caller-supplied `page` in `query` is overridden by pagination.
  const filtered = buildPageMetadata({
    ...base,
    path: '/recipes',
    query: { sort: 'popular', difficulty: 'easy', page: 99, empty: null },
    pagination: { page: 2, pageSize: 12, totalItems: 30 },
  });
  assert.equal(
    filtered.canonical,
    `${SITE}/en/recipes?difficulty=easy&page=2&sort=popular`,
  );
  assert.equal(filtered.prev, `${SITE}/en/recipes?difficulty=easy&sort=popular`);
  assert.equal(
    filtered.next,
    `${SITE}/en/recipes?difficulty=easy&page=3&sort=popular`,
  );
  // Hreflang alternates keep the same pagination/filter query.
  assert.deepEqual(filtered.hreflang, [
    {
      hreflang: 'en',
      href: `${SITE}/en/recipes?difficulty=easy&page=2&sort=popular`,
    },
    {
      hreflang: 'fa',
      href: `${SITE}/fa/recipes?difficulty=easy&page=2&sort=popular`,
    },
    {
      hreflang: 'x-default',
      href: `${SITE}/en/recipes?difficulty=easy&page=2&sort=popular`,
    },
  ]);

  // Persian pagination carries the locale prefix.
  const faPage2 = buildPageMetadata({
    path: '/categories/stews',
    locale: 'fa',
    title: 'خورش‌ها',
    description: 'دستورپخت خورش‌ها.',
    pagination: { page: 2, pageSize: 10, totalItems: 25 },
  });
  assert.equal(faPage2.canonical, `${SITE}/fa/categories/stews?page=2`);
  assert.equal(faPage2.prev, `${SITE}/fa/categories/stews`);
  assert.equal(faPage2.next, `${SITE}/fa/categories/stews?page=3`);
});

test('renderHeadTags emits title, canonical, hreflang, prev/next, Open Graph and Twitter tags', () => {
  const meta = buildPageMetadata({
    path: '/recipes',
    locale: 'en',
    title: 'All recipes',
    description: 'Browse every recipe on Cookella.',
    image: { url: '/images/recipes-og.png', alt: 'Recipe collage', width: 1200, height: 630 },
    keywords: ['recipes', 'cooking'],
    type: 'website',
    pagination: { page: 2, pageSize: 12, totalItems: 30 },
  });
  const tags = renderHeadTags(meta);

  const titleTag = tags.find((tag) => tag.tag === 'title');
  assert.deepEqual(titleTag, { tag: 'title', attrs: {}, text: 'All recipes' });

  const byName = (name) =>
    tags.find((tag) => tag.tag === 'meta' && tag.attrs.name === name);
  const byProperty = (property) =>
    tags.find((tag) => tag.tag === 'meta' && tag.attrs.property === property);
  const links = tags.filter((tag) => tag.tag === 'link');

  assert.equal(byName('description').attrs.content, 'Browse every recipe on Cookella.');
  assert.equal(byName('robots').attrs.content, 'index, follow');
  assert.equal(byName('keywords').attrs.content, 'recipes, cooking');
  assert.equal(byName('twitter:card').attrs.content, 'summary_large_image');
  assert.equal(byName('twitter:title').attrs.content, 'All recipes');
  assert.equal(byName('twitter:image').attrs.content, `${SITE}/images/recipes-og.png`);
  assert.equal(byName('twitter:image:alt').attrs.content, 'Recipe collage');

  assert.equal(byProperty('og:type').attrs.content, 'website');
  assert.equal(byProperty('og:title').attrs.content, 'All recipes');
  assert.equal(byProperty('og:url').attrs.content, `${SITE}/en/recipes?page=2`);
  assert.equal(byProperty('og:locale').attrs.content, 'en_US');
  assert.equal(byProperty('og:image').attrs.content, `${SITE}/images/recipes-og.png`);
  assert.equal(byProperty('og:image:width').attrs.content, '1200');
  assert.equal(byProperty('og:image:height').attrs.content, '630');
  assert.equal(byProperty('og:image:alt').attrs.content, 'Recipe collage');
  assert.equal(
    tags.filter((tag) => tag.attrs.property === 'og:locale:alternate').length,
    1,
  );

  const canonical = links.find((tag) => tag.attrs.rel === 'canonical');
  assert.equal(canonical.attrs.href, `${SITE}/en/recipes?page=2`);
  const alternates = links.filter((tag) => tag.attrs.rel === 'alternate');
  assert.deepEqual(
    alternates.map((tag) => [tag.attrs.hreflang, tag.attrs.href]),
    [
      ['en', `${SITE}/en/recipes?page=2`],
      ['fa', `${SITE}/fa/recipes?page=2`],
      ['x-default', `${SITE}/en/recipes?page=2`],
    ],
  );
  assert.equal(
    links.find((tag) => tag.attrs.rel === 'prev').attrs.href,
    `${SITE}/en/recipes`,
  );
  assert.equal(
    links.find((tag) => tag.attrs.rel === 'next').attrs.href,
    `${SITE}/en/recipes?page=3`,
  );

  // Deterministic output.
  assert.deepEqual(renderHeadTags(meta), tags);
});
