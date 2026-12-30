/**
 * Tests for per-page-type, per-locale SEO metadata management
 * (src/server/repositories/seo.repository.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runSeed } from '../scripts/seed.ts';
import { AdminAuthorizationError } from '../src/server/domain/admin/permissions.ts';
import {
  DEFAULT_SEO_METADATA,
  SEO_PAGE_TYPES,
  SeoError,
  SeoRepository,
  isSeoError,
  renderSeoTemplate,
} from '../src/server/repositories/seo.repository.ts';
import { listAuditLog } from '../src/server/repositories/audit.repository.ts';

const LOCALES = ['en', 'fa'];

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-seo-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  runSeed({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  return { db, dbPath };
}

function userId(db, email) {
  return Number(db.prepare('SELECT id FROM users WHERE email = ?').get(email).id);
}

function actor(db, email, role) {
  return { id: userId(db, email), role };
}

test('every page type and locale has metadata; seeded homepage rows are preserved', (t) => {
  const { db } = seededDatabase(t);
  const repo = new SeoRepository(db);

  const all = repo.listPageMetadata();
  assert.equal(all.length, SEO_PAGE_TYPES.length * LOCALES.length);
  assert.deepEqual(
    [...new Set(all.map((entry) => entry.pageType))].sort(),
    [...SEO_PAGE_TYPES].sort(),
  );
  for (const pageType of SEO_PAGE_TYPES) {
    for (const locale of LOCALES) {
      const entry = repo.getPageMetadata(pageType, locale);
      assert.ok(entry, `${pageType}/${locale} must exist`);
      assert.equal(entry.pageType, pageType);
      assert.equal(entry.locale, locale);
      assert.ok(entry.titleTemplate.length > 0);
      assert.ok(entry.canonicalPath.startsWith('/'));
      assert.ok(Array.isArray(entry.keywords));
      assert.equal(typeof entry.noindex, 'boolean');
    }
  }

  // Seeded bilingual homepage metadata was not overwritten by defaults.
  assert.equal(
    repo.getPageMetadata('homepage', 'en').titleTemplate,
    'Cookella — Recipes and cooking tutorials from around the world',
  );
  assert.equal(
    repo.getPageMetadata('homepage', 'fa').titleTemplate,
    'کوکلا — دستورپخت و آموزش آشپزی از سراسر جهان',
  );
  assert.ok(repo.getPageMetadata('recipe', 'fa').titleTemplate.includes('دستورپخت'));

  // Filters and unknown lookups.
  assert.equal(repo.listPageMetadata({ pageType: 'recipe' }).length, 2);
  assert.equal(repo.listPageMetadata({ pageType: 'recipe', locale: 'fa' }).length, 1);
  assert.equal(repo.getPageMetadata('nope', 'en'), undefined);
  assert.equal(repo.getPageMetadata('recipe', 'de'), undefined);

  // Template rendering helper.
  assert.equal(
    renderSeoTemplate('{title} Recipe | {site}', { title: 'Ghormeh Sabzi', site: 'Cookella' }),
    'Ghormeh Sabzi Recipe | Cookella',
  );
  assert.equal(renderSeoTemplate('Hello {missing}!', {}), 'Hello !');
});

test('admin edits per page type and locale are stored, independent and retrieved correctly', (t) => {
  const { db } = seededDatabase(t);
  const repo = new SeoRepository(db);
  const editor = actor(db, 'editor@cookella.example', 'editor');
  const translator = actor(db, 'translator@cookella.example', 'translator');

  // Baseline snapshot so we can prove untouched locales keep their defaults.
  const recipeEnBefore = repo.getPageMetadata('recipe', 'en');
  const categoryEnBefore = repo.getPageMetadata('category', 'en');

  // Update every page type in both locales with distinct values.
  for (const pageType of SEO_PAGE_TYPES) {
    for (const locale of LOCALES) {
      const who = locale === 'fa' ? translator : editor;
      const titleTemplate = `${pageType}-${locale} title | {site}`;
      const description = `Description for ${pageType} in ${locale}.`;
      const canonicalPath = `/t/${pageType}/{slug}`;
      const socialImage = `/img/${pageType}-${locale}.png`;
      const keywords = [`${pageType}`, locale];

      const saved = repo.updatePageMetadata(who, pageType, locale, {
        titleTemplate,
        description,
        canonicalPath,
        socialImage,
        ogTitle: `${pageType} ${locale} OG`,
        ogDescription: `OG description for ${pageType} in ${locale}`,
        keywords,
        noindex: pageType === 'tag' && locale === 'fa',
      });

      assert.equal(saved.titleTemplate, titleTemplate);
      assert.equal(saved.description, description);
      assert.equal(saved.canonicalPath, canonicalPath);
      assert.equal(saved.socialImage, socialImage);
      assert.equal(saved.ogTitle, `${pageType} ${locale} OG`);
      assert.equal(saved.ogDescription, `OG description for ${pageType} in ${locale}`);
      assert.deepEqual([...saved.keywords], keywords);
      assert.equal(saved.noindex, pageType === 'tag' && locale === 'fa');
      assert.equal(saved.pageType, pageType);
      assert.equal(saved.locale, locale);
    }
  }

  // Every edit is readable again, including from a new repository instance.
  const fresh = new SeoRepository(db);
  for (const pageType of SEO_PAGE_TYPES) {
    for (const locale of LOCALES) {
      const entry = fresh.getPageMetadata(pageType, locale);
      assert.equal(entry.titleTemplate, `${pageType}-${locale} title | {site}`);
      assert.equal(entry.description, `Description for ${pageType} in ${locale}.`);
      assert.equal(entry.canonicalPath, `/t/${pageType}/{slug}`);
      assert.equal(entry.socialImage, `/img/${pageType}-${locale}.png`);
      assert.deepEqual([...entry.keywords], [pageType, locale]);
      assert.equal(entry.noindex, pageType === 'tag' && locale === 'fa');
    }
  }

  // Editing one locale does not touch the other locale.
  fresh.updatePageMetadata(editor, 'recipe', 'en', {
    titleTemplate: 'Only English changed | {site}',
  });
  assert.equal(fresh.getPageMetadata('recipe', 'en').titleTemplate, 'Only English changed | {site}');
  assert.equal(fresh.getPageMetadata('recipe', 'fa').titleTemplate, 'recipe-fa title | {site}');
  // Partial patch preserves unspecified fields.
  assert.equal(fresh.getPageMetadata('recipe', 'en').description, 'Description for recipe in en.');
  assert.equal(fresh.getPageMetadata('recipe', 'en').socialImage, '/img/recipe-en.png');

  // Editing one page type does not touch another.
  fresh.updatePageMetadata(editor, 'category', 'en', { titleTemplate: 'Only category changed' });
  assert.equal(fresh.getPageMetadata('category', 'en').titleTemplate, 'Only category changed');
  assert.notEqual(
    fresh.getPageMetadata('category', 'en').titleTemplate,
    categoryEnBefore.titleTemplate,
  );
  assert.notEqual(recipeEnBefore.titleTemplate, 'Only English changed | {site}');

  // Audit trail: one entry per edit, tied to the actor and page type/locale.
  const audit = listAuditLog(db, { action: 'seo.update' });
  assert.equal(audit.length, SEO_PAGE_TYPES.length * LOCALES.length + 2);
  const recipeEnAudit = listAuditLog(db, {
    action: 'seo.update',
    entityId: 'recipe:en',
  });
  assert.equal(recipeEnAudit.length, 2);
  assert.equal(recipeEnAudit[0].actorId, editor.id);
  assert.equal(recipeEnAudit[0].entityType, 'seo_metadata');
  assert.equal(recipeEnAudit[0].afterState.titleTemplate, 'Only English changed | {site}');
  const tagFaAudit = listAuditLog(db, { action: 'seo.update', entityId: 'tag:fa' });
  assert.equal(tagFaAudit[0].actorId, translator.id);
  assert.equal(tagFaAudit[0].afterState.noindex, true);
});

test('resolved metadata renders title, description, canonical, social image, Open Graph and hreflang from stored templates', (t) => {
  const { db } = seededDatabase(t);
  const repo = new SeoRepository(db);
  const editor = actor(db, 'editor@cookella.example', 'editor');
  const translator = actor(db, 'translator@cookella.example', 'translator');

  // Defaults resolve on a fresh database.
  const defaultRecipe = repo.resolveMetadata({
    pageType: 'recipe',
    locale: 'en',
    variables: { title: 'Ghormeh Sabzi', slug: 'ghormeh-sabzi' },
  });
  assert.equal(defaultRecipe.title, 'Ghormeh Sabzi Recipe | Cookella');
  assert.equal(
    defaultRecipe.canonicalUrl,
    'https://cookella.example/en/recipes/ghormeh-sabzi',
  );
  assert.equal(defaultRecipe.canonical, defaultRecipe.canonicalUrl);
  assert.deepEqual(
    defaultRecipe.hreflang.map((entry) => entry.hreflang),
    ['en', 'fa', 'x-default'],
  );
  assert.equal(
    defaultRecipe.hreflang.find((entry) => entry.hreflang === 'fa').href,
    'https://cookella.example/fa/recipes/ghormeh-sabzi',
  );
  assert.equal(defaultRecipe.robots, 'index, follow');
  assert.equal(defaultRecipe.noindex, false);
  assert.equal(
    repo.resolveMetadata({ pageType: 'homepage', locale: 'en' }).canonicalUrl,
    'https://cookella.example/en',
  );

  // Custom bilingual templates.
  repo.updatePageMetadata(editor, 'recipe', 'en', {
    titleTemplate: '{title} Recipe | {site}',
    description: 'Cook {title} at home with our step-by-step guide.',
    canonicalPath: '/recipes/{slug}',
    socialImage: '/images/recipes/{slug}.png',
    ogTitle: '{title} — Cookella',
    ogDescription: 'Cook {title} tonight.',
    keywords: ['cooking', '{title}'],
    noindex: false,
  });
  repo.updatePageMetadata(translator, 'recipe', 'fa', {
    titleTemplate: '{title} | دستورپخت {site}',
    description: 'دستورپخت {title} را گام‌به‌گام بیاموزید.',
    canonicalPath: '/fa-recipes/{slug}',
    socialImage: '/images/fa-recipes/{slug}.png',
    keywords: ['آشپزی'],
    noindex: true,
  });

  const en = repo.resolveMetadata({
    pageType: 'recipe',
    locale: 'en',
    variables: { title: 'Ghormeh Sabzi', slug: 'ghormeh-sabzi' },
  });
  assert.equal(en.title, 'Ghormeh Sabzi Recipe | Cookella');
  assert.equal(en.description, 'Cook Ghormeh Sabzi at home with our step-by-step guide.');
  assert.equal(en.canonicalPath, '/recipes/ghormeh-sabzi');
  assert.equal(en.canonicalUrl, 'https://cookella.example/en/recipes/ghormeh-sabzi');
  assert.equal(en.socialImage, 'https://cookella.example/images/recipes/ghormeh-sabzi.png');
  assert.equal(en.ogTitle, 'Ghormeh Sabzi — Cookella');
  assert.equal(en.ogDescription, 'Cook Ghormeh Sabzi tonight.');
  assert.deepEqual([...en.keywords], ['cooking', '{title}']);
  assert.equal(en.noindex, false);
  assert.equal(en.robots, 'index, follow');
  assert.deepEqual(en.openGraph, {
    title: 'Ghormeh Sabzi — Cookella',
    description: 'Cook Ghormeh Sabzi tonight.',
    image: 'https://cookella.example/images/recipes/ghormeh-sabzi.png',
    url: 'https://cookella.example/en/recipes/ghormeh-sabzi',
    locale: 'en',
    siteName: 'Cookella',
  });
  assert.deepEqual(en.hreflang, [
    { hreflang: 'en', href: 'https://cookella.example/en/recipes/ghormeh-sabzi' },
    { hreflang: 'fa', href: 'https://cookella.example/fa/fa-recipes/ghormeh-sabzi' },
    { hreflang: 'x-default', href: 'https://cookella.example/en/recipes/ghormeh-sabzi' },
  ]);

  const fa = repo.resolveMetadata({
    pageType: 'recipe',
    locale: 'fa',
    variables: { title: 'قورمه سبزی', slug: 'ghormeh-sabzi' },
  });
  assert.equal(fa.title, 'قورمه سبزی | دستورپخت Cookella');
  assert.equal(fa.description, 'دستورپخت قورمه سبزی را گام‌به‌گام بیاموزید.');
  assert.equal(fa.canonicalUrl, 'https://cookella.example/fa/fa-recipes/ghormeh-sabzi');
  assert.equal(fa.socialImage, 'https://cookella.example/images/fa-recipes/ghormeh-sabzi.png');
  assert.equal(fa.noindex, true);
  assert.equal(fa.robots, 'noindex, nofollow');

  // The next edit is visible to the next resolution immediately.
  repo.updatePageMetadata(editor, 'recipe', 'en', {
    canonicalPath: '/dishes/{slug}',
    socialImage: 'https://cdn.cookella.example/og/recipe.png',
    noindex: true,
  });
  const enAfter = repo.resolveMetadata({
    pageType: 'recipe',
    locale: 'en',
    variables: { title: 'Ghormeh Sabzi', slug: 'ghormeh-sabzi' },
  });
  assert.equal(enAfter.canonicalUrl, 'https://cookella.example/en/dishes/ghormeh-sabzi');
  assert.equal(enAfter.socialImage, 'https://cdn.cookella.example/og/recipe.png');
  assert.equal(enAfter.noindex, true);
  assert.equal(enAfter.robots, 'noindex, nofollow');
  // en's hreflang entries and x-default follow the new en template, while
  // fa's entry still uses the fa template.
  assert.deepEqual(enAfter.hreflang, [
    { hreflang: 'en', href: 'https://cookella.example/en/dishes/ghormeh-sabzi' },
    { hreflang: 'fa', href: 'https://cookella.example/fa/fa-recipes/ghormeh-sabzi' },
    { hreflang: 'x-default', href: 'https://cookella.example/en/dishes/ghormeh-sabzi' },
  ]);

  // Editing the fa canonical template updates the fa hreflang entry for en.
  repo.updatePageMetadata(translator, 'recipe', 'fa', { canonicalPath: '/persian-dishes/{slug}' });
  assert.equal(
    enAfter.hreflang.find((entry) => entry.hreflang === 'fa').href,
    'https://cookella.example/fa/fa-recipes/ghormeh-sabzi',
  );
  assert.equal(
    repo
      .resolveMetadata({
        pageType: 'recipe',
        locale: 'en',
        variables: { title: 'Ghormeh Sabzi', slug: 'ghormeh-sabzi' },
      })
      .hreflang.find((entry) => entry.hreflang === 'fa').href,
    'https://cookella.example/fa/persian-dishes/ghormeh-sabzi',
  );

  // Site name, base URL overrides and unknown locale fallback.
  const custom = repo.resolveMetadata({
    pageType: 'recipe',
    locale: 'en',
    variables: { title: 'Ghormeh Sabzi', slug: 'ghormeh-sabzi' },
    siteName: 'My Kitchen',
    baseUrl: 'https://cooking.test/',
  });
  assert.equal(custom.title, 'Ghormeh Sabzi Recipe | My Kitchen');
  assert.equal(custom.canonicalUrl, 'https://cooking.test/en/dishes/ghormeh-sabzi');
  assert.equal(custom.openGraph.siteName, 'My Kitchen');
  assert.equal(
    repo.resolveMetadata({ pageType: 'recipe', locale: 'xx' }).locale,
    'en',
  );

  // Unknown page type is rejected.
  assert.throws(
    () => repo.resolveMetadata({ pageType: 'bogus', locale: 'en' }),
    (error) => error instanceof SeoError && error.code === 'INVALID_PAGE_TYPE',
  );
});

test('unauthorized roles cannot edit SEO metadata and invalid edits are rejected', (t) => {
  const { db } = seededDatabase(t);
  const repo = new SeoRepository(db);
  const before = repo.getPageMetadata('recipe', 'en');
  const auditBefore = listAuditLog(db, { entityType: 'seo_metadata' }).length;

  const forbidden = [
    actor(db, 'moderator@cookella.example', 'moderator'),
    { id: 999, role: 'support' },
    { id: 999, role: 'creator_manager' },
    { id: 999, role: 'creator' },
    { id: 999, role: 'user' },
    { id: 999, role: 'ghost' },
    null,
  ];

  for (const candidate of forbidden) {
    assert.throws(
      () => repo.updatePageMetadata(candidate, 'recipe', 'en', { titleTemplate: 'Hacked' }),
      (error) => error instanceof AdminAuthorizationError && error.code === 'FORBIDDEN',
    );
  }
  assert.deepEqual(repo.getPageMetadata('recipe', 'en'), before);
  assert.equal(listAuditLog(db, { entityType: 'seo_metadata' }).length, auditBefore);

  const editor = actor(db, 'editor@cookella.example', 'editor');
  const cases = [
    [() => repo.updatePageMetadata(editor, 'bogus', 'en', { titleTemplate: 'x' }), 'INVALID_PAGE_TYPE'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'de', { titleTemplate: 'x' }), 'INVALID_LOCALE'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'en', { titleTemplate: '   ' }), 'INVALID_TITLE'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'en', { description: 42 }), 'INVALID_DESCRIPTION'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'en', { canonicalPath: 'recipes/x' }), 'INVALID_CANONICAL'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'en', { canonicalPath: '//evil.example/x' }), 'INVALID_CANONICAL'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'en', { canonicalPath: '/a/../b' }), 'INVALID_CANONICAL'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'en', { canonicalPath: '/a b' }), 'INVALID_CANONICAL'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'en', { socialImage: 'javascript:alert(1)' }), 'INVALID_SOCIAL_IMAGE'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'en', { socialImage: 'data:image/png;base64,AAAA' }), 'INVALID_SOCIAL_IMAGE'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'en', { socialImage: '//cdn.example/x.png' }), 'INVALID_SOCIAL_IMAGE'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'en', { keywords: 'recipes' }), 'INVALID_KEYWORDS'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'en', { keywords: ['ok', ''] }), 'INVALID_KEYWORDS'],
    [() => repo.updatePageMetadata(editor, 'recipe', 'en', { noindex: 'yes' }), 'INVALID_NOINDEX'],
  ];

  for (const [run, code] of cases) {
    assert.throws(
      run,
      (error) => error instanceof SeoError && error.code === code && isSeoError(error),
      `expected ${code}`,
    );
  }

  assert.deepEqual(repo.getPageMetadata('recipe', 'en'), before);
  assert.equal(listAuditLog(db, { entityType: 'seo_metadata' }).length, auditBefore);

  // The writer roles may edit; translator edits Persian metadata.
  const translator = actor(db, 'translator@cookella.example', 'translator');
  assert.equal(
    repo.updatePageMetadata(translator, 'recipe', 'fa', { titleTemplate: 'Farsi title' }).titleTemplate,
    'Farsi title',
  );
  assert.equal(
    repo.getPageMetadata('recipe', 'en').titleTemplate,
    before.titleTemplate,
  );
  // Cleanup sanity: defaults constant covers every page type.
  assert.equal(Object.keys(DEFAULT_SEO_METADATA).length, SEO_PAGE_TYPES.length);
});
