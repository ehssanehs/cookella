import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildLocalizedShareUrl,
  buildRecipeSharePayload,
  buildShareChannels,
  buildSharePayload,
} from '../src/server/domain/social/share.ts';

/* -------------------------------------------------------------------------- */
/* Canonical URL + Open Graph                                                 */
/* -------------------------------------------------------------------------- */

test('share payload carries a canonical locale-prefixed URL and Open Graph fields', () => {
  const payload = buildSharePayload({
    path: '/recipes/khoresh-e-fesenjan',
    locale: 'en',
    title: 'Khoresh-e Fesenjan',
    description: 'A rich Persian walnut and pomegranate stew.',
    image: '/images/fesenjan.jpg',
    baseUrl: 'https://cookella.example',
  });

  assert.equal(payload.locale, 'en');
  assert.equal(payload.direction, 'ltr');
  assert.equal(payload.canonicalUrl, 'https://cookella.example/en/recipes/khoresh-e-fesenjan');
  assert.equal(payload.url, payload.canonicalUrl);

  const og = payload.openGraph;
  assert.equal(og.type, 'article');
  assert.equal(og.title, 'Khoresh-e Fesenjan');
  assert.equal(og.description, 'A rich Persian walnut and pomegranate stew.');
  assert.equal(og.url, payload.canonicalUrl);
  assert.equal(og.siteName, 'Cookella');
  assert.equal(og.locale, 'en_US');
  assert.deepEqual(og.localeAlternates, ['fa_IR']);
  assert.equal(og.image?.url, 'https://cookella.example/images/fesenjan.jpg');
  assert.equal(og.image?.alt, 'Khoresh-e Fesenjan');

  assert.equal(payload.twitter.card, 'summary_large_image');
  assert.equal(payload.twitter.title, 'Khoresh-e Fesenjan');

  // The rendered social tags include Open Graph and Twitter fields that
  // point at the same canonical URL.
  const ogUrlTag = payload.metaTags.find((tag) => tag.attrs.property === 'og:url');
  assert.equal(ogUrlTag?.attrs.content, payload.canonicalUrl);
  const ogTitleTag = payload.metaTags.find((tag) => tag.attrs.property === 'og:title');
  assert.equal(ogTitleTag?.attrs.content, 'Khoresh-e Fesenjan');
  const canonicalTag = payload.metaTags.find(
    (tag) => tag.tag === 'link' && tag.attrs.rel === 'canonical',
  );
  assert.equal(canonicalTag?.attrs.href, payload.canonicalUrl);
});

test('Persian shares use the /fa prefix, RTL direction and Persian Open Graph locale', () => {
  const payload = buildSharePayload({
    path: '/recipes/adasi',
    locale: 'fa',
    title: 'عدسی',
    description: 'یک سوپ گرم ایرانی.',
  });

  assert.equal(payload.locale, 'fa');
  assert.equal(payload.lang, 'fa');
  assert.equal(payload.direction, 'rtl');
  assert.equal(payload.canonicalUrl, 'https://cookella.example/fa/recipes/adasi');
  assert.equal(payload.openGraph.url, payload.canonicalUrl);
  assert.equal(payload.openGraph.locale, 'fa_IR');
  assert.deepEqual(payload.openGraph.localeAlternates, ['en_US']);
  // No image supplied: Twitter falls back to the small summary card.
  assert.equal(payload.twitter.card, 'summary');
  assert.equal(payload.imageUrl, null);
});

test('existing locale prefixes are replaced rather than stacked; unknown locales fall back to English', () => {
  const payload = buildSharePayload({
    path: '/fa/recipes/soup',
    locale: 'en',
    title: 'Soup',
    description: 'Warm and simple.',
    baseUrl: 'https://cookella.example/',
  });
  assert.equal(payload.canonicalUrl, 'https://cookella.example/en/recipes/soup');

  const fallback = buildSharePayload({
    path: '/recipes/soup',
    locale: 'de',
    title: 'Soup',
    description: 'Warm and simple.',
  });
  assert.equal(fallback.locale, 'en');
  assert.match(fallback.canonicalUrl, /^https:\/\/cookella\.example\/en\/recipes\/soup$/);

  assert.equal(
    buildLocalizedShareUrl('/recipes/soup', 'fa'),
    'https://cookella.example/fa/recipes/soup',
  );
});

/* -------------------------------------------------------------------------- */
/* Channel links                                                              */
/* -------------------------------------------------------------------------- */

test('share channels encode the canonical URL and title for each platform', () => {
  const payload = buildSharePayload({
    path: '/recipes/khoresh',
    locale: 'en',
    title: 'Khoresh & Rice',
    description: 'Family favourite',
    baseUrl: 'https://cookella.example',
  });
  const encodedUrl = encodeURIComponent('https://cookella.example/en/recipes/khoresh');
  const channels = payload.channels;

  assert.ok(channels.x.includes(`url=${encodedUrl}`));
  assert.ok(channels.x.includes('text=Khoresh%20%26%20Rice'));
  assert.ok(channels.facebook.includes(`u=${encodedUrl}`));
  assert.ok(channels.telegram.includes(`url=${encodedUrl}`));
  assert.ok(channels.whatsapp.includes(encodedUrl));
  assert.ok(channels.linkedin.includes(`url=${encodedUrl}`));
  assert.ok(channels.email.startsWith('mailto:?subject='));
  assert.ok(channels.email.includes(encodedUrl));
  assert.ok(channels.pinterest.includes(`url=${encodedUrl}`));

  const direct = buildShareChannels('https://cookella.example/en/x', 'A B', 'C D');
  assert.ok(direct.x.startsWith('https://twitter.com/intent/tweet?'));
  assert.equal(direct.facebook, 'https://www.facebook.com/sharer/sharer.php?u=https%3A%2F%2Fcookella.example%2Fen%2Fx');
});

/* -------------------------------------------------------------------------- */
/* Recipe helper                                                              */
/* -------------------------------------------------------------------------- */

test('recipe share helper derives the canonical recipe path per locale', () => {
  const en = buildRecipeSharePayload(
    {
      slug: 'tahdig',
      title: 'Tahdig',
      description: 'Crispy Persian rice crust.',
      image: 'https://cdn.cookella.example/tahdig.jpg',
    },
    'en',
  );
  assert.equal(en.canonicalUrl, 'https://cookella.example/en/recipes/tahdig');
  assert.equal(en.openGraph.image?.url, 'https://cdn.cookella.example/tahdig.jpg');
  assert.equal(en.openGraph.type, 'article');

  const fa = buildRecipeSharePayload(
    { slug: '/recipes/tahdig/', title: 'تهدیگ', description: 'لایه ترد برنج.' },
    'fa',
    { baseUrl: 'https://cookella.example' },
  );
  assert.equal(fa.canonicalUrl, 'https://cookella.example/fa/recipes/tahdig');
  assert.equal(fa.direction, 'rtl');
  assert.equal(fa.openGraph.locale, 'fa_IR');

  assert.throws(() => buildRecipeSharePayload({ slug: '', title: 'x', description: 'y' }, 'en'));
});
