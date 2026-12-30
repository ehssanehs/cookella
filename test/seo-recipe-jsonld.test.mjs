/**
 * Tests for the Schema.org Recipe JSON-LD builder and serializer
 * (src/server/domain/seo/jsonld.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  SCHEMA_ORG_CONTEXT,
  buildRecipeJsonLd,
  formatIsoDuration,
  formatRecipeYield,
  renderJsonLdScript,
  serializeJsonLd,
} from '../src/server/domain/seo/index.ts';

const SITE = 'https://cookella.example';

function recipeInput(overrides = {}) {
  return {
    name: 'Ghormeh Sabzi',
    description: 'A classic Persian herb stew with lamb, kidney beans and dried limes.',
    url: `${SITE}/en/recipes/ghormeh-sabzi`,
    locale: 'en',
    image: `${SITE}/images/recipes/ghormeh-sabzi.jpg`,
    author: { name: 'Sara Ahmadi', url: `${SITE}/creators/sara` },
    datePublished: '2026-01-10T08:00:00Z',
    dateModified: '2026-02-15T09:30:00Z',
    prepMinutes: 20,
    cookMinutes: 100,
    totalMinutes: 120,
    servings: 4,
    recipeCategory: 'Main course',
    recipeCuisine: 'Iranian',
    keywords: ['Persian stew', 'herbs'],
    recipeIngredient: ['400 g lamb shoulder', '2 cups fresh parsley', '4 dried limes'],
    recipeInstructions: [
      { text: 'Soak the kidney beans overnight.', name: 'Prepare the beans' },
      { text: 'Fry the onions until golden.' },
      { text: 'Simmer everything for 90 minutes.' },
    ],
    nutrition: {
      calories: 420,
      protein_g: 28,
      carbs_g: 30,
      fat_g: 22,
      sodium_mg: 540,
    },
    aggregateRating: { average: 4.6, count: 25 },
    dietaryFlags: ['gluten-free', 'dairy-free'],
    ...overrides,
  };
}

test('JSON-LD contains every required Recipe field with the correct types', () => {
  const jsonLd = buildRecipeJsonLd(recipeInput(), { siteName: 'Cookella' });

  assert.equal(jsonLd['@context'], SCHEMA_ORG_CONTEXT);
  assert.equal(jsonLd['@context'], 'https://schema.org');
  assert.equal(jsonLd['@type'], 'Recipe');
  assert.equal(jsonLd.name, 'Ghormeh Sabzi');
  assert.equal(jsonLd.inLanguage, 'en');
  assert.equal(jsonLd.url, `${SITE}/en/recipes/ghormeh-sabzi`);

  // image: array of absolute URLs
  assert.ok(Array.isArray(jsonLd.image));
  assert.deepEqual(jsonLd.image, [`${SITE}/images/recipes/ghormeh-sabzi.jpg`]);
  assert.ok(jsonLd.image.every((entry) => typeof entry === 'string'));

  // recipeYield: string
  assert.equal(typeof jsonLd.recipeYield, 'string');
  assert.equal(jsonLd.recipeYield, '4 servings');

  // ISO 8601 durations
  assert.equal(jsonLd.prepTime, 'PT20M');
  assert.equal(jsonLd.cookTime, 'PT1H40M');
  assert.equal(jsonLd.totalTime, 'PT2H');

  // recipeIngredient: array of strings
  assert.ok(Array.isArray(jsonLd.recipeIngredient));
  assert.deepEqual(jsonLd.recipeIngredient, [
    '400 g lamb shoulder',
    '2 cups fresh parsley',
    '4 dried limes',
  ]);
  assert.ok(jsonLd.recipeIngredient.every((entry) => typeof entry === 'string'));

  // recipeInstructions: array of HowToStep objects with 1-based positions
  assert.ok(Array.isArray(jsonLd.recipeInstructions));
  assert.equal(jsonLd.recipeInstructions.length, 3);
  assert.deepEqual(jsonLd.recipeInstructions[0], {
    '@type': 'HowToStep',
    position: 1,
    text: 'Soak the kidney beans overnight.',
    name: 'Prepare the beans',
  });
  assert.deepEqual(jsonLd.recipeInstructions[1], {
    '@type': 'HowToStep',
    position: 2,
    text: 'Fry the onions until golden.',
  });
  assert.equal(jsonLd.recipeInstructions[2].position, 3);
  assert.ok(
    jsonLd.recipeInstructions.every(
      (step) => step['@type'] === 'HowToStep' && typeof step.text === 'string',
    ),
  );

  // aggregateRating: AggregateRating with numeric values
  assert.deepEqual(jsonLd.aggregateRating, {
    '@type': 'AggregateRating',
    ratingValue: 4.6,
    reviewCount: 25,
    bestRating: 5,
    worstRating: 1,
  });
  assert.equal(typeof jsonLd.aggregateRating.ratingValue, 'number');
  assert.equal(typeof jsonLd.aggregateRating.reviewCount, 'number');
  assert.ok(Number.isInteger(jsonLd.aggregateRating.reviewCount));

  // author, dates, category, cuisine, keywords, nutrition, diets
  assert.deepEqual(jsonLd.author, {
    '@type': 'Person',
    name: 'Sara Ahmadi',
    url: `${SITE}/creators/sara`,
  });
  assert.equal(jsonLd.datePublished, '2026-01-10T08:00:00.000Z');
  assert.equal(jsonLd.dateModified, '2026-02-15T09:30:00.000Z');
  assert.equal(jsonLd.recipeCategory, 'Main course');
  assert.equal(jsonLd.recipeCuisine, 'Iranian');
  assert.equal(jsonLd.keywords, 'Persian stew, herbs');
  assert.equal(jsonLd.description, 'A classic Persian herb stew with lamb, kidney beans and dried limes.');
  assert.deepEqual(jsonLd.nutrition, {
    '@type': 'NutritionInformation',
    calories: '420 calories',
    proteinContent: '28 g',
    carbohydrateContent: '30 g',
    fatContent: '22 g',
    sodiumContent: '540 mg',
  });
  assert.deepEqual(jsonLd.suitableForDiet, [
    'https://schema.org/GlutenFreeDiet',
    'https://schema.org/LowLactoseDiet',
  ]);

  // Video is out of scope and must never appear.
  assert.equal('video' in jsonLd, false);
  assert.equal(serializeJsonLd(jsonLd).includes('video'), false);
});

test('JSON-LD serializes to valid JSON that parses back to the same object', () => {
  const jsonLd = buildRecipeJsonLd(recipeInput(), { siteName: 'Cookella' });
  const serialized = serializeJsonLd(jsonLd);

  assert.equal(typeof serialized, 'string');
  const parsed = JSON.parse(serialized);
  assert.deepEqual(parsed, jsonLd);
  assert.equal(parsed['@type'], 'Recipe');
  assert.equal(parsed['@context'], 'https://schema.org');
  assert.equal(parsed.aggregateRating['@type'], 'AggregateRating');
  assert.equal(parsed.recipeInstructions[0]['@type'], 'HowToStep');

  // Arrays, numbers and booleans keep their JSON types after parsing.
  assert.ok(Array.isArray(parsed.recipeIngredient));
  assert.ok(Array.isArray(parsed.recipeInstructions));
  assert.ok(Array.isArray(parsed.image));
  assert.equal(typeof parsed.aggregateRating.ratingValue, 'number');
  assert.equal(typeof parsed.recipeYield, 'string');

  // Escaping: `<`, `>`, `&`, U+2028 and U+2029 are emitted as \uXXXX, so the
  // payload can never break out of a <script> element and still parses.
  const dangerous = {
    '@context': 'https://schema.org',
    '@type': 'Recipe',
    name: '</script><script>alert("xss")</script> & more',
    description: 'line\u2028sep\u2029para',
  };
  const safe = serializeJsonLd(dangerous);
  assert.equal(safe.includes('</script>'), false);
  assert.equal(safe.includes('<'), false);
  assert.equal(safe.includes('>'), false);
  assert.equal(safe.includes('&'), false);
  assert.equal(safe.includes('\u2028'), false);
  assert.equal(safe.includes('\u2029'), false);
  assert.match(safe, /\\u003c\/script\\u003e/);
  assert.deepEqual(JSON.parse(safe), dangerous);

  // Script rendering wraps the escaped JSON and exposes no closing tag early.
  const script = renderJsonLdScript(dangerous);
  assert.ok(script.startsWith('<script type="application/ld+json">'));
  assert.ok(script.endsWith('</script>'));
  assert.equal(script.indexOf('</script>'), script.length - '</script>'.length);
  const inner = script.slice(
    '<script type="application/ld+json">'.length,
    -'</script>'.length,
  );
  assert.deepEqual(JSON.parse(inner), dangerous);
});

test('durations, yields and localized values are formatted correctly', () => {
  assert.equal(formatIsoDuration(0), 'PT0M');
  assert.equal(formatIsoDuration(5), 'PT5M');
  assert.equal(formatIsoDuration(60), 'PT1H');
  assert.equal(formatIsoDuration(90), 'PT1H30M');
  assert.equal(formatIsoDuration(150), 'PT2H30M');
  assert.equal(formatIsoDuration(null), 'PT0M');
  assert.equal(formatIsoDuration(-10), 'PT0M');
  assert.equal(formatIsoDuration(Number.NaN), 'PT0M');

  assert.equal(formatRecipeYield(1, 'en'), '1 serving');
  assert.equal(formatRecipeYield(4, 'en'), '4 servings');
  assert.equal(formatRecipeYield(4, 'fa'), '۴ نفر');
  assert.equal(formatRecipeYield(4, 'unknown'), '4 servings');
  assert.equal(formatRecipeYield(0, 'en'), '1 serving');

  // Persian recipe: RTL language tag, Persian yield digits, localized steps.
  const fa = buildRecipeJsonLd(
    recipeInput({
      locale: 'fa',
      name: 'قورمه سبزی',
      author: null,
      url: `${SITE}/fa/recipes/ghormeh-sabzi`,
      servings: 4,
      keywords: 'خورش ایرانی',
      recipeInstructions: ['لوبیاها را خیس کنید.', { text: 'پیازها را سرخ کنید.' }],
      aggregateRating: { ratingValue: 4.25, reviewCount: 12 },
    }),
    { siteName: 'کوکلا' },
  );
  assert.equal(fa.inLanguage, 'fa');
  assert.equal(fa.recipeYield, '۴ نفر');
  assert.equal(fa.keywords, 'خورش ایرانی');
  assert.equal(fa.url, `${SITE}/fa/recipes/ghormeh-sabzi`);
  assert.equal(fa.recipeInstructions.length, 2);
  assert.equal(fa.recipeInstructions[0].text, 'لوبیاها را خیس کنید.');
  assert.equal(fa.aggregateRating.ratingValue, 4.25);
  assert.equal(fa.author['@type'], 'Organization');
  assert.equal(fa.author.name, 'کوکلا');

  // totalTime falls back to prep + cook when not stored.
  const derived = buildRecipeJsonLd(recipeInput({ prepMinutes: 15, cookMinutes: 45, totalMinutes: null }));
  assert.equal(derived.totalTime, 'PT1H');
  const zero = buildRecipeJsonLd(recipeInput({ prepMinutes: 0, cookMinutes: 0, totalMinutes: 0 }));
  assert.equal(zero.prepTime, 'PT0M');
  assert.equal(zero.cookTime, 'PT0M');
  assert.equal(zero.totalTime, 'PT0M');
});

test('alternative input shapes, omission rules and guards', () => {
  // String steps and `ingredients`/`instructions` aliases; blank entries dropped.
  const alternate = buildRecipeJsonLd({
    name: '  Tomato Soup  ',
    url: '/recipes/tomato-soup',
    image: { url: '/images/tomato.jpg', alt: 'Tomato soup', width: 1200, height: 800 },
    ingredients: ['2 kg tomatoes', '  ', '1 onion'],
    instructions: ['Chop everything.', '', 'Simmer for 30 minutes.'],
    recipeYield: '4 bowls',
    prepMinutes: 10,
    cookMinutes: 30,
    locale: 'en',
  });
  assert.equal(alternate.name, 'Tomato Soup');
  assert.equal(alternate.url, `${SITE}/recipes/tomato-soup`);
  assert.deepEqual(alternate.image, [
    { '@type': 'ImageObject', url: `${SITE}/images/tomato.jpg`, caption: 'Tomato soup', width: 1200, height: 800 },
  ]);
  assert.deepEqual(alternate.recipeIngredient, ['2 kg tomatoes', '1 onion']);
  assert.deepEqual(alternate.recipeInstructions, [
    { '@type': 'HowToStep', position: 1, text: 'Chop everything.' },
    { '@type': 'HowToStep', position: 2, text: 'Simmer for 30 minutes.' },
  ]);
  assert.equal(alternate.recipeYield, '4 bowls');
  assert.equal(alternate.totalTime, 'PT40M');
  assert.equal(alternate.author['@type'], 'Organization');
  assert.equal(alternate.author.name, 'Cookella');
  assert.equal('aggregateRating' in alternate, false);
  assert.equal('nutrition' in alternate, false);
  assert.equal('suitableForDiet' in alternate, false);
  assert.equal('keywords' in alternate, false);

  // Explicit yield arrays keep list form.
  const listYield = buildRecipeJsonLd(recipeInput({ recipeYield: ['1 loaf', 12] }));
  assert.deepEqual(listYield.recipeYield, ['1 loaf', '12 servings']);

  // aggregateRating omission rules.
  const noRatings = buildRecipeJsonLd(recipeInput({ aggregateRating: { average: 4.5, count: 0 } }));
  assert.equal('aggregateRating' in noRatings, false);
  const missingRating = buildRecipeJsonLd(recipeInput({ aggregateRating: null }));
  assert.equal('aggregateRating' in missingRating, false);
  const outOfRange = buildRecipeJsonLd(recipeInput({ aggregateRating: { average: 9, count: 3 } }));
  assert.equal('aggregateRating' in outOfRange, false);
  const badRatings = buildRecipeJsonLd(recipeInput({ aggregateRating: { average: Number.NaN, count: 3 } }));
  assert.equal('aggregateRating' in badRatings, false);

  // reviewCount alias and integer rounding.
  const aliased = buildRecipeJsonLd(
    recipeInput({ aggregateRating: { ratingValue: 4.333, reviewCount: 7.9 } }),
  );
  assert.deepEqual(aliased.aggregateRating, {
    '@type': 'AggregateRating',
    ratingValue: 4.33,
    reviewCount: 7,
    bestRating: 5,
    worstRating: 1,
  });

  // Invalid urls are dropped, never emitted as bogus links.
  const noUrl = buildRecipeJsonLd(recipeInput({ url: 'javascript:alert(1)', image: 'data:image/png;base64,AA' }));
  assert.equal('url' in noUrl, false);
  assert.equal('image' in noUrl, false);

  // Deterministic: same input (not mutated) yields identical output.
  const input = recipeInput();
  const before = JSON.stringify(input);
  const first = buildRecipeJsonLd(input);
  const second = buildRecipeJsonLd(input);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(input), before);
});
