/**
 * Server-side HTML renderer for the cookbook print view.
 *
 * The print view is a self-contained document intended for reading and for the
 * browser's print dialog:
 *  - no interactive controls: no links, buttons, inputs, forms, details,
 *    scripts or focusable elements;
 *  - no external asset references: no stylesheet links, fonts, images or
 *    remote URLs. Styling is a single inline `<style>` block using logical
 *    properties so the Persian (RTL) layout mirrors correctly;
 *  - every dynamic value is HTML-escaped, and URL schemes inside recipe text
 *    are neutralised so untrusted content cannot smuggle a remote reference
 *    into the printable document.
 *
 * `renderCookbookPrintView` accepts the already user-scoped export document
 * produced by `buildCookbookExport`, so foreign notes can never reach print.
 */
import type { CookbookExportDocument, ExportedRecipe } from './export.ts';
import { getCookbookStrings } from './strings.ts';

const HTML_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
});

/** Escapes text for use in HTML element content or a quoted attribute. */
export function escapeHtml(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return text.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

/**
 * Escapes text and removes URL schemes (`http:`, `https:`, `ftp:`, `//`-style
 * and `javascript:`) so the rendered print document contains no reference
 * that could be resolved as an external asset.
 */
export function sanitizePrintText(value: unknown): string {
  const escaped = escapeHtml(value);
  return escaped
    .replace(/\b(?:https?|ftp|file|data|javascript):\/\//gi, '')
    .replace(/\b(?:https?|ftp|file|javascript):/gi, '')
    .replace(/\/\//g, '/');
}

function formatTime(minutes: number | null): string | null {
  if (minutes === null || !Number.isFinite(minutes)) return null;
  return String(minutes);
}

function renderRecipeBody(
  recipe: ExportedRecipe,
  strings: ReturnType<typeof getCookbookStrings>,
): string {
  const parts: string[] = [];
  const meta: string[] = [];
  if (recipe.category !== null && recipe.category !== '') {
    meta.push(`${escapeHtml(strings.category)}: ${sanitizePrintText(recipe.category)}`);
  }
  const totalTime = formatTime(recipe.totalTimeMinutes);
  if (totalTime !== null) {
    meta.push(`${escapeHtml(strings.totalTime)}: ${escapeHtml(totalTime)} ${escapeHtml(strings.minutes)}`);
  }
  if (recipe.rating !== null && Number.isFinite(recipe.rating)) {
    meta.push(`${escapeHtml(strings.rating)}: ${escapeHtml(Math.round(recipe.rating * 10) / 10)}/5`);
  } else {
    meta.push(`${escapeHtml(strings.rating)}: ${escapeHtml(strings.unrated)}`);
  }
  parts.push(`<p class="meta">${meta.join(' &middot; ')}</p>`);
  if (recipe.description !== null && recipe.description.trim() !== '') {
    parts.push(`<p class="description">${sanitizePrintText(recipe.description)}</p>`);
  }
  if (recipe.ingredients.length > 0) {
    parts.push(`<h4>${escapeHtml(strings.ingredients)}</h4>`);
    parts.push('<ul class="ingredients">');
    for (const ingredient of recipe.ingredients) {
      parts.push(`<li>${sanitizePrintText(ingredient)}</li>`);
    }
    parts.push('</ul>');
  }
  if (recipe.steps.length > 0) {
    parts.push(`<h4>${escapeHtml(strings.steps)}</h4>`);
    parts.push('<ol class="steps">');
    for (const step of recipe.steps) {
      parts.push(`<li>${sanitizePrintText(step)}</li>`);
    }
    parts.push('</ol>');
  }
  return parts.join('\n');
}

function renderRecipeArticle(
  recipe: ExportedRecipe,
  strings: ReturnType<typeof getCookbookStrings>,
  extraMeta: string,
): string {
  const lines: string[] = [];
  lines.push('<article class="recipe">');
  lines.push(`<h3>${sanitizePrintText(recipe.title)}</h3>`);
  lines.push(`<p class="recipe-id">${escapeHtml(strings.recipeId)}: ${sanitizePrintText(recipe.recipeId)}</p>`);
  if (extraMeta !== '') lines.push(`<p class="meta">${extraMeta}</p>`);
  lines.push(renderRecipeBody(recipe, strings));
  lines.push('</article>');
  return lines.join('\n');
}

const PRINT_STYLES = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
html { font-size: 11pt; }
body {
  margin: 0;
  padding: 24px;
  font-family: Georgia, "Times New Roman", serif;
  line-height: 1.55;
  color: #1c1c1c;
  background: #ffffff;
}
main { max-width: 52rem; margin-inline: auto; }
header { border-block-end: 2px solid #1c1c1c; padding-block-end: 8px; margin-block-end: 20px; }
h1 { font-size: 1.8rem; margin: 0 0 4px; }
h2 { font-size: 1.3rem; margin-block: 28px 10px; padding-block-end: 4px; border-block-end: 1px solid #999; break-after: avoid; }
h3 { font-size: 1.1rem; margin-block: 18px 2px; break-after: avoid; }
h4 { font-size: 0.95rem; margin-block: 10px 4px; break-after: avoid; }
p { margin-block: 4px; }
.meta, .recipe-id, .subtitle { color: #444444; font-size: 0.9rem; }
.brand { font-weight: bold; letter-spacing: 0.08em; text-transform: uppercase; font-size: 0.8rem; }
.recipe { padding: 10px 14px; margin-block: 10px; border: 1px solid #cccccc; border-radius: 4px; break-inside: avoid-page; }
.note { padding: 8px 12px; border-inline-start: 3px solid #666666; margin-block: 8px; white-space: pre-wrap; }
ul, ol { margin-block: 4px; padding-inline-start: 22px; }
li { margin-block: 2px; }
.empty { color: #555555; font-style: italic; }
footer { margin-block-start: 28px; padding-block-start: 8px; border-block-start: 1px solid #999999; color: #555555; font-size: 0.85rem; }
@media print {
  body { padding: 0; }
  .recipe { border-color: #999999; }
}
`;

export interface PrintViewInput {
  document: CookbookExportDocument;
  /** Optional page heading override (already plain text). */
  heading?: string;
}

/**
 * Renders the complete printable HTML document for one user's cookbook export.
 * Output contains no `<script>`, no interactive elements and no external URLs.
 */
export function renderCookbookPrintView(input: PrintViewInput): string {
  if (input === null || typeof input !== 'object' || input.document === null) {
    throw new TypeError('renderCookbookPrintView input must be an object.');
  }
  const doc = input.document;
  const strings = getCookbookStrings(doc.locale);
  const lang = doc.locale === 'fa' ? 'fa' : 'en';
  const dir = lang === 'fa' ? 'rtl' : 'ltr';
  const heading =
    typeof input.heading === 'string' && input.heading.trim() !== ''
      ? input.heading
      : strings.printTitle;

  const body: string[] = [];

  body.push('<header>');
  body.push(`<p class="brand">${escapeHtml(strings.brand)}</p>`);
  body.push(`<h1>${sanitizePrintText(heading)}</h1>`);
  body.push('<p class="subtitle">');
  body.push(`${escapeHtml(strings.ownerLabel)}: ${sanitizePrintText(doc.userId)}<br>`);
  body.push(`${escapeHtml(strings.exportedAt)}: ${sanitizePrintText(doc.exportedAt)}`);
  body.push('</p>');
  body.push('</header>');

  body.push('<section class="favorites">');
  body.push(`<h2>${escapeHtml(strings.favorites)} (${escapeHtml(doc.favorites.length)})</h2>`);
  if (doc.favorites.length === 0) {
    body.push(`<p class="empty">${escapeHtml(strings.noFavorites)}</p>`);
  } else {
    for (const favorite of doc.favorites) {
      const added = `${escapeHtml(strings.addedOn)}: ${sanitizePrintText(favorite.addedAt)}`;
      body.push(renderRecipeArticle(favorite.recipe, strings, added));
    }
  }
  body.push('</section>');

  body.push('<section class="collections">');
  body.push(`<h2>${escapeHtml(strings.collections)} (${escapeHtml(doc.collections.length)})</h2>`);
  if (doc.collections.length === 0) {
    body.push(`<p class="empty">${escapeHtml(strings.noCollections)}</p>`);
  } else {
    for (const collection of doc.collections) {
      body.push('<div class="collection">');
      body.push(`<h3>${sanitizePrintText(collection.name)}</h3>`);
      const visibility =
        collection.visibility === 'shared'
          ? strings.collectionShared
          : strings.collectionPrivate;
      const collectionMeta: string[] = [escapeHtml(visibility)];
      if (collection.description !== null && collection.description !== '') {
        collectionMeta.push(sanitizePrintText(collection.description));
      }
      body.push(`<p class="meta">${collectionMeta.join(' &middot; ')}</p>`);
      if (collection.items.length === 0) {
        body.push(`<p class="empty">${escapeHtml(strings.items)}: 0</p>`);
      } else {
        for (const item of collection.items) {
          const added = `${escapeHtml(strings.addedOn)}: ${sanitizePrintText(item.addedAt)}`;
          body.push(renderRecipeArticle(item.recipe, strings, added));
        }
      }
      body.push('</div>');
    }
  }
  body.push('</section>');

  body.push('<section class="notes">');
  body.push(`<h2>${escapeHtml(strings.privateNotes)} (${escapeHtml(doc.notes.length)})</h2>`);
  if (doc.notes.length === 0) {
    body.push(`<p class="empty">${escapeHtml(strings.noNotes)}</p>`);
  } else {
    for (const note of doc.notes) {
      body.push('<div class="note-block">');
      body.push(`<h3>${sanitizePrintText(note.recipeTitle)}</h3>`);
      body.push(`<p class="recipe-id">${escapeHtml(strings.recipeId)}: ${sanitizePrintText(note.recipeId)}</p>`);
      body.push(`<p class="note">${sanitizePrintText(note.body)}</p>`);
      body.push('</div>');
    }
  }
  body.push('</section>');

  body.push('<section class="history">');
  body.push(`<h2>${escapeHtml(strings.cookingHistory)} (${escapeHtml(doc.cookingHistory.length)})</h2>`);
  if (doc.cookingHistory.length === 0) {
    body.push(`<p class="empty">${escapeHtml(strings.noHistory)}</p>`);
  } else {
    body.push('<ul class="history-list">');
    for (const entry of doc.cookingHistory) {
      const rating =
        entry.personalRating === null
          ? strings.unrated
          : `${entry.personalRating}/5`;
      const bits = [
        `${escapeHtml(strings.cookedOn)}: ${sanitizePrintText(entry.cookedAt)}`,
        `${escapeHtml(strings.personalRating)}: ${escapeHtml(rating)}`,
      ];
      if (entry.servings !== null) {
        bits.push(`${escapeHtml(strings.servings)}: ${escapeHtml(entry.servings)}`);
      }
      let item = `<li>${sanitizePrintText(entry.recipeTitle)} (${sanitizePrintText(entry.recipeId)}) &middot; ${bits.join(' &middot; ')}`;
      if (entry.notes !== null && entry.notes.trim() !== '') {
        item += `<br>${sanitizePrintText(entry.notes)}`;
      }
      item += '</li>';
      body.push(item);
    }
    body.push('</ul>');
  }
  body.push('</section>');

  body.push('<section class="saved-ai">');
  body.push(`<h2>${escapeHtml(strings.savedAiRecipes)} (${escapeHtml(doc.savedAiRecipes.length)})</h2>`);
  if (doc.savedAiRecipes.length === 0) {
    body.push(`<p class="empty">${escapeHtml(strings.noSavedAiRecipes)}</p>`);
  } else {
    body.push('<ul class="saved-ai-list">');
    for (const recipe of doc.savedAiRecipes) {
      body.push(
        `<li>${sanitizePrintText(recipe.title)} &middot; ${escapeHtml(strings.aiGeneratedNotice)}</li>`,
      );
    }
    body.push('</ul>');
  }
  body.push('</section>');

  body.push('<footer>');
  body.push(`${escapeHtml(strings.brand)} &middot; ${escapeHtml(strings.cookbookTitle)}`);
  body.push('</footer>');

  return [
    '<!DOCTYPE html>',
    `<html lang="${lang}" dir="${dir}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${sanitizePrintText(heading)} &middot; ${escapeHtml(strings.brand)}</title>`,
    `<style>${PRINT_STYLES}</style>`,
    '</head>',
    '<body>',
    '<main class="cookbook-print">',
    body.join('\n'),
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
