/**
 * Tests for deterministic sitemap and robots.txt construction
 * (src/server/domain/seo/sitemap.ts and robots.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_ROBOTS_DISALLOW,
  DYNAMIC_ROUTE_GROUPS,
  PRIVATE_ROUTE_PREFIXES,
  PUBLIC_STATIC_ROUTES,
  SITEMAP_CHANGEFREQS,
  SITEMAP_FILE_NAME,
  SITEMAP_NAMESPACE,
  SITEMAP_XHTML_NAMESPACE,
  buildRobotsTxt,
  buildSitemapEntries,
  buildSitemapUrl,
  buildSitemapXml,
  escapeXml,
  normalizeSitemapLastmod,
  normalizeSitemapPriority,
  renderSitemapXml,
} from '../src/server/domain/seo/index.ts';

const SITE = 'https://cookella.example';
const LOCALES = ['en', 'fa'];

test('sitemap URL construction covers every locale-prefixed public static route', () => {
  const entries = buildSitemapEntries();

  // 5 public static routes x 2 locales.
  assert.equal(PUBLIC_STATIC_ROUTES.length, 5);
  assert.equal(entries.length, PUBLIC_STATIC_ROUTES.length * LOCALES.length);

  const expectedPaths = [
    '/',
    '/recipes',
    '/categories',
    '/countries',
    '/regions',
  ];
  const expectedLocs = expectedPaths.flatMap((path) =>
    LOCALES.map((locale) => `${SITE}/${locale}${path === '/' ? '' : path}`),
  );
  assert.deepEqual(
    entries.map((entry) => entry.loc),
    expectedLocs,
  );
  assert.deepEqual(
    entries.map((entry) => entry.path),
    expectedPaths.flatMap((path) => LOCALES.map((locale) => `/${locale}${path === '/' ? '' : path}`)),
  );
  assert.deepEqual(
    entries.map((entry) => entry.locale),
    expectedPaths.flatMap(() => LOCALES),
  );

  // Every URL is absolute, HTTPS and locale-prefixed.
  for (const entry of entries) {
    const url = new URL(entry.loc);
    assert.equal(url.origin, SITE);
    assert.ok(LOCALES.includes(url.pathname.split('/')[1]));
  }

  // Every entry carries en, fa and x-default alternates; x-default is English.
  for (const entry of entries) {
    assert.deepEqual(entry.alternates.map((alternate) => alternate.hreflang), [
      'en',
      'fa',
      'x-default',
    ]);
    assert.equal(entry.alternates[0].href, `${SITE}/en${new URL(entry.loc).pathname.replace(/^\/(en|fa)/, '')}`);
    assert.equal(entry.alternates[1].href, `${SITE}/fa${new URL(entry.loc).pathname.replace(/^\/(en|fa)/, '')}`);
    assert.equal(entry.alternates[2].href, entry.alternates[0].href);
  }

  // Homepage canonical form: /en and /fa, no trailing slash.
  assert.equal(entries[0].loc, `${SITE}/en`);
  assert.equal(entries[1].loc, `${SITE}/fa`);
  assert.equal(entries[2].loc, `${SITE}/en/recipes`);

  // Default changefreq/priority per static route.
  assert.equal(entries[0].changefreq, 'daily');
  assert.equal(entries[0].priority, 1);
  assert.equal(entries[0].lastmod, null);
  assert.equal(entries[2].changefreq, 'daily');
  assert.equal(entries[2].priority, 0.9);
  assert.equal(entries[6].changefreq, 'weekly');
  assert.equal(entries[6].priority, 0.8);

  // Deterministic across calls.
  assert.deepEqual(buildSitemapEntries(), entries);
});

test('sitemap includes dynamic recipes, taxonomy and extra routes deterministically', () => {
  const content = {
    recipes: [
      { slug: 'soup', lastmod: '2026-02-03T10:00:00Z' },
      { slug: 'kebab' },
      { slug: 'soup' },
      { slug: 'bad/slug' },
      { slug: '' },
      { slug: '..\\evil' },
    ],
    categories: [{ slug: 'stews', lastmod: '2026-01-20' }],
    countries: [{ slug: 'iran' }],
    regions: [{ slug: 'gilan', countrySlug: 'iran' }],
    tags: [{ slug: 'quick', priority: 2 }],
    collections: [{ slug: 'winter' }],
    extra: [{ path: '/about', lastmod: '2026-01-15', changefreq: 'yearly', priority: -1 }],
  };

  const entries = buildSitemapEntries(content);
  const locs = entries.map((entry) => entry.loc);

  // Static (10) + kebab (2) + soup (2) + categories (2) + countries (2)
  // + regions (2) + tags (2) + collections (2) + extra (2) = 26.
  assert.equal(entries.length, 26);
  assert.equal(new Set(locs).size, locs.length);

  // Invalid slugs are skipped entirely.
  assert.ok(!locs.some((loc) => loc.includes('bad') || loc.includes('evil')));
  assert.ok(locs.includes(`${SITE}/en/recipes/kebab`));
  assert.ok(locs.includes(`${SITE}/fa/recipes/kebab`));
  assert.ok(locs.includes(`${SITE}/en/recipes/soup`));
  assert.ok(locs.includes(`${SITE}/fa/recipes/soup`));
  assert.ok(locs.includes(`${SITE}/en/categories/stews`));
  assert.ok(locs.includes(`${SITE}/fa/categories/stews`));
  assert.ok(locs.includes(`${SITE}/en/countries/iran`));
  assert.ok(locs.includes(`${SITE}/en/regions/gilan`));
  assert.ok(locs.includes(`${SITE}/en/tags/quick`));
  assert.ok(locs.includes(`${SITE}/en/collections/winter`));
  assert.ok(locs.includes(`${SITE}/en/about`));
  assert.ok(locs.includes(`${SITE}/fa/about`));

  // Ordering: static first, then dynamic groups in declared order, sorted by
  // slug inside each group, locales en then fa, extra last.
  const dynamicLocs = locs.slice(10);
  assert.deepEqual(
    dynamicLocs.map((loc) => new URL(loc).pathname),
    [
      '/en/recipes/kebab',
      '/fa/recipes/kebab',
      '/en/recipes/soup',
      '/fa/recipes/soup',
      '/en/categories/stews',
      '/fa/categories/stews',
      '/en/countries/iran',
      '/fa/countries/iran',
      '/en/regions/gilan',
      '/fa/regions/gilan',
      '/en/tags/quick',
      '/fa/tags/quick',
      '/en/collections/winter',
      '/fa/collections/winter',
      '/en/about',
      '/fa/about',
    ],
  );

  // lastmod is normalized to YYYY-MM-DD; defaults come from the route group.
  const soupEn = entries.find((entry) => entry.loc === `${SITE}/en/recipes/soup`);
  assert.equal(soupEn.lastmod, '2026-02-03');
  assert.equal(soupEn.changefreq, 'weekly');
  assert.equal(soupEn.priority, 0.8);
  const kebabEn = entries.find((entry) => entry.loc === `${SITE}/en/recipes/kebab`);
  assert.equal(kebabEn.lastmod, null);
  assert.equal(
    entries.find((entry) => entry.loc === `${SITE}/en/categories/stews`).priority,
    0.7,
  );
  assert.equal(
    entries.find((entry) => entry.loc === `${SITE}/en/regions/gilan`).priority,
    0.6,
  );
  assert.equal(
    entries.find((entry) => entry.loc === `${SITE}/en/collections/winter`).priority,
    0.5,
  );

  // Explicit overrides: priority is clamped to 1.0; negative becomes 0.
  assert.equal(entries.find((entry) => entry.loc === `${SITE}/en/tags/quick`).priority, 1);
  const about = entries.find((entry) => entry.loc === `${SITE}/en/about`);
  assert.equal(about.priority, 0);
  assert.equal(about.changefreq, 'yearly');
  assert.equal(about.lastmod, '2026-01-15');

  // Determinism: shuffling the content arrays produces identical entries.
  const shuffled = buildSitemapEntries({
    ...content,
    recipes: [{ slug: 'soup', lastmod: '2026-02-03T10:00:00Z' }, { slug: 'kebab' }],
    extra: [...content.extra].reverse(),
  });
  const reordered = buildSitemapEntries({
    ...content,
    recipes: [{ slug: 'soup', lastmod: '2026-02-03T10:00:00Z' }, { slug: 'kebab' }, { slug: 'soup' }].reverse(),
  });
  assert.deepEqual(shuffled, entries);
  assert.deepEqual(reordered, entries);

  // Localized slug overrides produce per-locale paths and alternates.
  const localized = buildSitemapEntries({
    recipes: [{ slug: 'ghormeh-sabzi', alternates: { fa: 'ghormeh-sabzi-fa' } }],
  });
  const faEntry = localized.find((entry) => entry.loc === `${SITE}/fa/recipes/ghormeh-sabzi-fa`);
  assert.ok(faEntry);
  assert.equal(faEntry.path, '/fa/recipes/ghormeh-sabzi-fa');
  assert.deepEqual(faEntry.alternates, [
    { hreflang: 'en', href: `${SITE}/en/recipes/ghormeh-sabzi` },
    { hreflang: 'fa', href: `${SITE}/fa/recipes/ghormeh-sabzi-fa` },
    { hreflang: 'x-default', href: `${SITE}/en/recipes/ghormeh-sabzi` },
  ]);
  const enEntry = localized.find((entry) => entry.loc === `${SITE}/en/recipes/ghormeh-sabzi`);
  assert.deepEqual(enEntry.alternates, faEntry.alternates);

  // Custom base URL with trailing slash and path prefix.
  const custom = buildSitemapEntries({}, { baseUrl: 'https://cooking.test/' });
  assert.equal(custom[0].loc, 'https://cooking.test/en');
  assert.equal(custom[1].loc, 'https://cooking.test/fa');

  // Constants exposed for consumers.
  assert.equal(DYNAMIC_ROUTE_GROUPS.length, 6);
  assert.ok(SITEMAP_CHANGEFREQS.includes('weekly'));
});

test('sitemap XML is well-formed, escaped, deterministic and references alternates', () => {
  const content = {
    recipes: [{ slug: 'soup', lastmod: '2026-02-03T10:00:00Z' }],
    extra: [{ path: '/about' }],
  };
  const entries = buildSitemapEntries(content);
  const xml = buildSitemapXml(content);

  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'));
  assert.ok(xml.includes(`<urlset xmlns="${SITEMAP_NAMESPACE}" xmlns:xhtml="${SITEMAP_XHTML_NAMESPACE}">`));
  assert.ok(xml.endsWith('</urlset>\n'));
  assert.equal(renderSitemapXml(entries), xml);

  // One <url> block per entry.
  assert.equal((xml.match(/<url>/g) ?? []).length, entries.length);
  assert.equal((xml.match(/<\/url>/g) ?? []).length, entries.length);
  assert.equal((xml.match(/<loc>/g) ?? []).length, entries.length);

  // Each block carries three xhtml:link alternates.
  assert.equal((xml.match(/<xhtml:link rel="alternate"/g) ?? []).length, entries.length * 3);
  assert.ok(
    xml.includes(
      `    <loc>${SITE}/en/recipes/soup</loc>\n` +
        `    <xhtml:link rel="alternate" hreflang="en" href="${SITE}/en/recipes/soup"/>\n` +
        `    <xhtml:link rel="alternate" hreflang="fa" href="${SITE}/fa/recipes/soup"/>\n` +
        `    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE}/en/recipes/soup"/>\n` +
        `    <lastmod>2026-02-03</lastmod>\n` +
        `    <changefreq>weekly</changefreq>\n` +
        `    <priority>0.8</priority>\n` +
        `  </url>`,
    ),
  );

  // Deterministic byte-for-byte, independent of input order.
  assert.equal(
    buildSitemapXml(content),
    buildSitemapXml({
      recipes: [{ slug: 'soup', lastmod: '2026-02-03T10:00:00Z' }],
      extra: [{ path: '/about' }],
    }),
  );
  assert.equal(xml, buildSitemapXml(content));

  // XML escaping for `&`, `<`, `>` and quotes; non-HTTP entries are skipped.
  assert.equal(
    escapeXml(`a & b < c > d " e ' f`),
    'a &amp; b &lt; c &gt; d &quot; e &apos; f',
  );
  const rendered = renderSitemapXml([
    {
      loc: 'https://cookella.example/en/search?a=1&b=2',
      alternates: [{ hreflang: 'en', href: 'https://cookella.example/en/search?a=1&b=2' }],
      lastmod: null,
      changefreq: 'monthly',
      priority: 0.5,
    },
    { loc: 'javascript:alert(1)', alternates: [], lastmod: null, changefreq: null, priority: null },
  ]);
  assert.ok(rendered.includes('<loc>https://cookella.example/en/search?a=1&amp;b=2</loc>'));
  assert.ok(rendered.includes('href="https://cookella.example/en/search?a=1&amp;b=2"'));
  assert.equal((rendered.match(/<url>/g) ?? []).length, 1);
  assert.equal(rendered.includes('javascript'), false);

  // Helper normalization.
  assert.equal(normalizeSitemapLastmod('2026-02-03T10:00:00Z'), '2026-02-03');
  assert.equal(normalizeSitemapLastmod('not a date'), null);
  assert.equal(normalizeSitemapLastmod(null), null);
  assert.equal(normalizeSitemapPriority(0.456, 0.5), 0.46);
  assert.equal(normalizeSitemapPriority(9, 0.5), 1);
  assert.equal(normalizeSitemapPriority(-3, 0.5), 0);
  assert.equal(normalizeSitemapPriority('high', 0.5), 0.5);
  assert.equal(buildSitemapUrl(), `${SITE}/${SITEMAP_FILE_NAME}`);
  assert.equal(buildSitemapUrl('https://cooking.test/'), 'https://cooking.test/sitemap.xml');
});

test('robots.txt allows crawling and references the absolute sitemap URL', () => {
  const robots = buildRobotsTxt();

  assert.ok(robots.includes('User-agent: *'));
  assert.ok(robots.includes('Allow: /'));
  assert.ok(robots.includes(`Sitemap: ${SITE}/sitemap.xml`));
  assert.ok(robots.endsWith('\n'));
  assert.ok(robots.startsWith('# robots.txt for Cookella\n'));

  // Never a blanket disallow; private areas are disallowed per locale.
  const lines = robots.trimEnd().split('\n');
  assert.equal(lines.includes('Disallow: /'), false);
  assert.ok(!lines.some((line) => line.trim() === 'Disallow:/*' || line.trim() === 'Disallow: /*'));
  assert.ok(lines.includes('Disallow: /api/'));
  for (const locale of LOCALES) {
    for (const prefix of PRIVATE_ROUTE_PREFIXES) {
      assert.ok(
        lines.includes(`Disallow: /${locale}/${prefix}`),
        `expected /${locale}/${prefix} to be disallowed`,
      );
    }
  }

  // Default disallow list is sorted and contains no root entry.
  assert.deepEqual([...DEFAULT_ROBOTS_DISALLOW], [...DEFAULT_ROBOTS_DISALLOW].sort());
  assert.ok(!DEFAULT_ROBOTS_DISALLOW.includes('/'));

  // Only one User-agent group, one Allow line, one Sitemap line by default.
  assert.equal(lines.filter((line) => line.startsWith('User-agent:')).length, 1);
  assert.equal(lines.filter((line) => line.startsWith('Allow:')).length, 1);
  assert.equal(lines.filter((line) => line.startsWith('Sitemap:')).length, 1);

  // Deterministic.
  assert.equal(buildRobotsTxt(), robots);

  // Custom base URL, multiple sitemaps and custom disallow list.
  const custom = buildRobotsTxt({
    baseUrl: 'https://cooking.test/',
    sitemapPaths: ['/sitemap.xml', '/news-sitemap.xml', 'https://cdn.cookella.test/sitemap-extra.xml'],
    disallow: ['/private/', '/private/', '/', '//evil.test/x', 'no-slash', '/bad\r\nUser-agent: evil', '/a/../b'],
  });
  assert.ok(custom.includes('# https://cooking.test\n'));
  assert.ok(custom.includes('Sitemap: https://cooking.test/sitemap.xml'));
  assert.ok(custom.includes('Sitemap: https://cooking.test/news-sitemap.xml'));
  assert.ok(custom.includes('Sitemap: https://cdn.cookella.test/sitemap-extra.xml'));
  assert.ok(custom.split('\n').includes('Disallow: /private/'));
  assert.equal(custom.split('\n').filter((line) => line.startsWith('Disallow:')).length, 1);
  assert.equal(custom.split('\n').filter((line) => line.startsWith('User-agent:')).length, 1);
  assert.ok(custom.split('\n').includes('Allow: /'));

  // allowAll suppresses all Disallow entries but keeps Allow and Sitemap.
  const open = buildRobotsTxt({ allowAll: true });
  assert.equal(open.split('\n').some((line) => line.startsWith('Disallow:')), false);
  assert.ok(open.includes('Allow: /'));
  assert.ok(open.includes(`Sitemap: ${SITE}/sitemap.xml`));

  // Custom user agent is cleaned to a single line.
  const agent = buildRobotsTxt({ userAgent: 'CookellaBot\r\nDisallow: /' });
  assert.ok(agent.includes('User-agent: CookellaBot Disallow: /'));
  assert.equal(agent.split('\n').filter((line) => line.startsWith('Disallow: /') && line === 'Disallow: /').length, 0);
});
