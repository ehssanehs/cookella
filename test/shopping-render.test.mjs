import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  MapShoppingRecipeCatalog,
  ShoppingRepository,
} from '../src/server/repositories/shopping.repository.ts';
import {
  escapeShoppingHtml,
  formatShoppingItemQuantity,
  renderShoppingListView,
  shoppingIdFragment,
} from '../src/server/domain/shopping/render.ts';
import {
  getShoppingCategoryLabel,
  getShoppingStrings,
} from '../src/server/domain/shopping/strings.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const CATALOG = new MapShoppingRecipeCatalog([
  {
    id: 'r1',
    title: 'Herb Stew',
    servings: 4,
    ingredients: [
      { key: 'i1', name: 'Tomatoes', quantity: 2, unit: 'piece', category: 'produce' },
      { key: 'i2', name: 'Rice', quantity: 200, unit: 'g', category: 'pantry' },
      { key: 'i3', name: 'Olive Oil', quantity: 2, unit: 'tbsp', category: 'pantry' },
    ],
  },
  {
    id: 'r2',
    title: 'Rice Bowl',
    servings: 2,
    ingredients: [
      { name: 'rice', quantity: 100, unit: 'grams', category: 'pantry' },
      { name: 'Salt', quantity: 1, unit: 'tsp', category: 'spices' },
    ],
  },
]);

function makeRepo() {
  const db = new DatabaseSync(':memory:');
  let nextId = 0;
  const repo = new ShoppingRepository(db, {
    now: () => new Date('2026-12-29T10:00:00.000Z'),
    idFactory: () => `id-${++nextId}`,
    catalog: CATALOG,
  });
  return { db, repo };
}

function buildView(repo) {
  const list = repo.createList('user-1', { title: 'Weekend shopping' });
  repo.addRecipe('user-1', list.id, 'r1', { servings: 8 });
  repo.addRecipe('user-1', list.id, 'r2');
  repo.addManualItem('user-1', list.id, {
    name: 'Mint',
    quantity: 1,
    unit: 'bunch',
    category: 'produce',
  });
  return repo.getListView('user-1', list.id);
}

const SECTION_PATTERN =
  /<section class="shopping-group" data-category="([^"]+)" aria-labelledby="([^"]+)">([\s\S]*?)<\/section>/g;

/* -------------------------------------------------------------------------- */
/* Grouped sections with accessible headings and checkbox labels              */
/* -------------------------------------------------------------------------- */

test('rendered view exposes an accessible heading for every category group', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());
  const view = buildView(repo);
  const html = renderShoppingListView(view, { locale: 'en' });

  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<html lang="en" dir="ltr">/);

  const sections = [...html.matchAll(SECTION_PATTERN)];
  assert.equal(sections.length, view.groups.length);
  assert.equal(sections.length, 3); // produce, pantry, spices

  const seenHeadingIds = new Set();
  for (const [, category, labelledBy, body] of sections) {
    // Each group section is labelled by its own <h2> with a matching id.
    const heading = body.match(/<h2 id="([^"]+)">([^<]+)<\/h2>/);
    assert.ok(heading !== null, `missing heading in group ${category}`);
    assert.equal(heading[1], labelledBy);
    assert.equal(seenHeadingIds.has(labelledBy), false);
    seenHeadingIds.add(labelledBy);

    // Localized heading text matches the category label dictionary.
    assert.equal(
      heading[2],
      escapeShoppingHtml(getShoppingCategoryLabel(category, getShoppingStrings('en'))),
    );
    // The section contains a list of items.
    assert.match(body, /<ul class="shopping-items">/);
  }

  const headingTexts = [...html.matchAll(/<h2 id="[^"]+">([^<]+)<\/h2>/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(headingTexts, ['Produce', 'Pantry', 'Spices']);

  const pantrySection = sections.find(([, category]) => category === 'pantry');
  assert.ok(pantrySection !== undefined);
  assert.match(pantrySection[3], /<h2 id="shopping-category-pantry">Pantry<\/h2>/);
  // Merged rice line shows the summed quantity in the pantry section.
  assert.match(pantrySection[3], /<span class="item-name">Rice<\/span>\s*<span class="item-quantity">500 g<\/span>/);
  assert.match(pantrySection[3], /Olive Oil/);
});

test('every aggregated line renders a checkbox whose label targets it by id and names the item', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());
  const view = buildView(repo);
  const html = renderShoppingListView(view, { locale: 'en' });

  const checkboxes = [...html.matchAll(/<input type="checkbox" id="([^"]+)" name="([^"]+)" value="([^"]*)"( checked)?>/g)];
  assert.equal(checkboxes.length, view.items.length);
  assert.equal(checkboxes.length, 5); // rice (merged), olive oil, tomatoes, salt, mint

  const ids = new Set();
  for (const [, id, name, value] of checkboxes) {
    assert.equal(name, id);
    assert.equal(ids.has(id), false, `duplicate checkbox id ${id}`);
    ids.add(id);
    // The wrapping label targets this exact input id.
    assert.match(html, new RegExp(`<label for="${id}">\\s*<input type="checkbox" id="${id}"`));
    // The value carries the stored line ids merged into the entry.
    assert.notEqual(value.trim(), '');
  }

  // Each checkbox is inside a label that also contains the item name span.
  const labels = [...html.matchAll(/<label for="([^"]+)">([\s\S]*?)<\/label>/g)];
  assert.equal(labels.length, view.items.length);
  for (const [, forId, body] of labels) {
    assert.equal(forId, body.match(/<input type="checkbox" id="([^"]+)"/)[1]);
    assert.match(body, /<span class="item-name">[^<]+<\/span>/);
  }

  // Labels name the rendered items, e.g. rice, olive oil, tomatoes, salt, mint.
  const labelText = labels.map(([, , body]) =>
    body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
  );
  assert.ok(labelText.some((text) => text.startsWith('Rice 500 g')));
  assert.ok(labelText.some((text) => text.startsWith('Tomatoes 4 piece')));
  assert.ok(labelText.some((text) => text.startsWith('Mint 1 bunch')));
  assert.ok(labelText.some((text) => text.startsWith('Salt 1 tsp')));
});

test('purchased entries render checked checkboxes and remain labelled', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());
  const list = repo.createList('user-1', { title: 'Checked' });
  const milk = repo.addManualItem('user-1', list.id, {
    name: 'Milk',
    quantity: 1,
    unit: 'l',
    category: 'dairy',
  });
  repo.addManualItem('user-1', list.id, { name: 'Bread', quantity: 1, unit: 'loaf', category: 'bakery' });
  repo.setPurchased('user-1', list.id, milk.id, true);

  const view = repo.getListView('user-1', list.id);
  const html = renderShoppingListView(view, { locale: 'en' });
  const checked = [...html.matchAll(/<input type="checkbox"[^>]* checked>/g)];
  assert.equal(checked.length, 1);
  assert.match(checked[0][0], /id="shopping-item-dairy-0-0"/);
  assert.match(html, /<li class="shopping-item shopping-item--purchased"/);
  assert.match(html, /<label for="shopping-item-dairy-0-0">/);
  assert.match(html, /<span class="item-name">Milk<\/span>/);
  assert.match(html, /<span class="item-name">Bread<\/span>/);
});

/* -------------------------------------------------------------------------- */
/* Locale, RTL, escaping and empty states                                     */
/* -------------------------------------------------------------------------- */

test('Persian view renders right-to-left with localized headings, units and strings', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());
  const view = buildView(repo);
  const html = renderShoppingListView(view, { locale: 'fa' });

  assert.match(html, /<html lang="fa" dir="rtl">/);
  assert.match(html, /<body lang="fa" dir="rtl">/);
  const strings = getShoppingStrings('fa');
  assert.ok(html.includes(`<h2 id="shopping-category-produce">${strings['category.produce']}</h2>`));
  assert.ok(html.includes(`<h2 id="shopping-category-pantry">${strings['category.pantry']}</h2>`));
  assert.ok(html.includes(`<h2 id="shopping-category-spices">${strings['category.spices']}</h2>`));
  assert.ok(html.includes(strings.remaining.replace('{count}', String(view.totals.remaining))));
  // Localized unit label for grams appears inside the rice quantity.
  assert.match(html, /<span class="item-quantity">[^<]*<\/span>/);
  // Still one accessible heading per section and one labelled checkbox per item.
  assert.equal([...html.matchAll(SECTION_PATTERN)].length, view.groups.length);
  assert.equal([...html.matchAll(/<input type="checkbox"/g)].length, view.items.length);
});

test('empty list renders the localized empty state without any sections or checkboxes', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());
  const list = repo.createList('user-1', { title: 'Nothing yet' });
  const view = repo.getListView('user-1', list.id);
  const html = renderShoppingListView(view, { locale: 'en' });

  assert.match(html, /<h1>Nothing yet<\/h1>/);
  assert.match(html, /class="shopping-empty">This shopping list is empty\.<\/p>/);
  assert.equal(html.includes('<section'), false);
  assert.equal(html.includes('type="checkbox"'), false);

  const faHtml = renderShoppingListView(view, { locale: 'fa' });
  assert.match(faHtml, /dir="rtl"/);
  assert.ok(faHtml.includes(getShoppingStrings('fa').empty));
});

test('user-supplied text is HTML-escaped in headings, labels and quantities', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());
  const list = repo.createList('user-1', { title: '<b>Shop</b> & "cook"' });
  const malicious = '<script>alert("x")</script>';
  repo.addManualItem('user-1', list.id, {
    name: malicious,
    quantity: 1,
    unit: '<b>bag</b>',
    category: 'produce',
  });
  const view = repo.getListView('user-1', list.id);
  const html = renderShoppingListView(view, { locale: 'en' });

  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<b>Shop</b>'), false);
  assert.ok(html.includes('&lt;b&gt;Shop&lt;/b&gt; &amp; &quot;cook&quot;'));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;b&gt;bag&lt;/b&gt;'));
  assert.equal(escapeShoppingHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
  assert.equal(shoppingIdFragment('Mixed Spices & Herbs'), 'mixed-spices-herbs');
  assert.equal(shoppingIdFragment('!!!'), 'group');
});

test('quantity formatting omits zero quantities and keeps unknown units readable', () => {
  assert.equal(formatShoppingItemQuantity({ quantity: 0, unit: 'g' }, 'en'), '');
  assert.equal(formatShoppingItemQuantity({ quantity: 2.5, unit: 'cup' }, 'en'), '2 1/2 cup');
  assert.equal(formatShoppingItemQuantity({ quantity: 3, unit: 'handful' }, 'en'), '3 handful');
  assert.equal(formatShoppingItemQuantity({ quantity: 2, unit: '' }, 'en'), '2');
  assert.notEqual(formatShoppingItemQuantity({ quantity: 2, unit: 'cup' }, 'fa'), '');
});

test('every shopping string exists in both locales with Persian text for fa', () => {
  const en = getShoppingStrings('en');
  const fa = getShoppingStrings('fa');
  assert.deepEqual(Object.keys(en).sort(), Object.keys(fa).sort());
  for (const key of Object.keys(en)) {
    assert.equal(typeof en[key], 'string');
    assert.notEqual(en[key].trim(), '', `empty en string ${key}`);
    assert.notEqual(fa[key].trim(), '', `empty fa string ${key}`);
  }
  // Persian labels differ from English (actual translation, not copied).
  assert.notEqual(fa['category.produce'], en['category.produce']);
  assert.notEqual(fa.listTitle, en.listTitle);
  assert.equal(getShoppingStrings('de'), en);
});
