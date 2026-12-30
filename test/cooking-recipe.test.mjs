/**
 * Recipe loader tests for the cooking surface: a fresh database seeded by the
 * project's own seed script must yield a localized, published recipe with
 * ordered steps and ingredients, and unpublished/unknown recipes must be
 * rejected. No remote asset data is carried into the cooking view model.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runSeed } from '../scripts/seed.ts';
import { loadCookingRecipe } from '../src/server/domain/cooking/recipe.ts';

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-cooking-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  runSeed({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  return db;
}

test('loads a published recipe with localized steps and ingredients', (t) => {
  const db = seededDatabase(t);

  const en = loadCookingRecipe(db, 'ghormeh-sabzi', 'en');
  assert.ok(en !== null);
  assert.equal(en.recipeId, 'ghormeh-sabzi');
  assert.equal(en.slug, 'ghormeh-sabzi');
  assert.equal(en.locale, 'en');
  assert.equal(en.direction, 'ltr');
  assert.ok(en.title.length > 0);
  assert.ok(en.servings > 0);
  assert.ok(en.steps.length >= 4);
  assert.ok(en.ingredients.length >= 5);

  // Steps are ordered, carry stable ids and preserve durations/tips/safety notes.
  assert.deepEqual(en.steps.map((step) => step.position), en.steps.map((_, index) => index + 1));
  assert.equal(en.steps[0].id, 'step-1');
  assert.equal(en.steps[0].durationMinutes, 8);
  assert.ok(en.steps[0].instruction.length > 0);
  assert.ok(en.steps.some((step) => step.tip !== null));
  assert.ok(en.steps.some((step) => step.safetyNote !== null));
  assert.ok(en.steps.every((step) => step.id === `step-${step.position}`));
  assert.ok(en.steps.every((step) => !('imageUrl' in step)), 'no image URLs are exposed');

  const ingredients = en.ingredients;
  assert.equal(ingredients[0].id, 'ing-1');
  assert.ok(ingredients.every((ingredient) => ingredient.id === `ing-${ingredient.id.split('-')[1]}`));
  assert.ok(ingredients.some((ingredient) => ingredient.quantity > 0));
  assert.ok(ingredients.every((ingredient) => ingredient.name.length > 0));
  assert.ok(!('imageUrl' in en), 'the cooking view model carries no media');
});

test('localizes instructions, tips, ingredients and direction for Persian', (t) => {
  const db = seededDatabase(t);
  const en = loadCookingRecipe(db, 'ghormeh-sabzi', 'en');
  const fa = loadCookingRecipe(db, 'ghormeh-sabzi', 'fa');
  assert.ok(en !== null && fa !== null);
  assert.equal(fa.locale, 'fa');
  assert.equal(fa.direction, 'rtl');
  assert.notEqual(fa.title, en.title);
  assert.notEqual(fa.steps[0].instruction, en.steps[0].instruction);
  assert.notEqual(fa.ingredients[0].name, en.ingredients[0].name);
  assert.equal(fa.steps.length, en.steps.length);
  assert.equal(fa.ingredients.length, en.ingredients.length);
  assert.equal(fa.steps[0].durationMinutes, en.steps[0].durationMinutes);
  // Persian text contains Persian characters.
  assert.match(fa.steps[0].instruction, /[\u0600-\u06FF]/);
  assert.match(fa.ingredients[0].name, /[\u0600-\u06FF]/);
});

test('unknown, unpublished and deleted recipes are not loadable', (t) => {
  const db = seededDatabase(t);
  assert.equal(loadCookingRecipe(db, 'does-not-exist', 'en'), null);
  assert.equal(loadCookingRecipe(db, '', 'en'), null);

  const published = loadCookingRecipe(db, 'margherita-pizza', 'en');
  assert.ok(published !== null);

  db.prepare("UPDATE recipes SET status = 'draft' WHERE slug = ?").run('margherita-pizza');
  assert.equal(loadCookingRecipe(db, 'margherita-pizza', 'en'), null);

  db.prepare("UPDATE recipes SET status = 'published', deleted_at = ? WHERE slug = ?").run(
    '2026-12-29T00:00:00.000Z',
    'margherita-pizza',
  );
  assert.equal(loadCookingRecipe(db, 'margherita-pizza', 'en'), null);
});

test('an unknown locale falls back to English content and LTR', (t) => {
  const db = seededDatabase(t);
  const fallback = loadCookingRecipe(db, 'ghormeh-sabzi', 'de');
  const en = loadCookingRecipe(db, 'ghormeh-sabzi', 'en');
  assert.ok(fallback !== null && en !== null);
  assert.equal(fallback.locale, 'en');
  assert.equal(fallback.direction, 'ltr');
  assert.equal(fallback.title, en.title);
});
