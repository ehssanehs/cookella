/**
 * Server-side HTML renderer for the shopping-list management view.
 *
 * The renderer is pure (no database, no filesystem, no clock) and returns a
 * complete, self-contained HTML document so the view can be served directly
 * by the route handler and asserted in rendered-output tests.
 *
 * Accessibility contract:
 *  - the document declares the locale's `lang` and `dir` (`fa` is `rtl`),
 *  - every category group is a `<section>` labelled by its own `<h2>` via
 *    `aria-labelledby`, giving the page one heading per grocery section,
 *  - every aggregated line is a `<label for="…">` wrapping a
 *    `<input type="checkbox">` whose `id` matches the label's `for`, so the
 *    item name and quantity form the checkbox's accessible name.
 *
 * All user-supplied text (item names, units, list titles, categories) is
 * HTML-escaped. No scripts, external stylesheets or remote assets are used.
 */
import {
  formatQuantity,
  getUnitLabel,
} from '../units/conversion.ts';
import {
  getDirection,
  resolveLocaleCode,
  type LocaleCode,
} from '../../i18n/locale.ts';
import type {
  AggregatedShoppingItem,
  ShoppingListView,
} from '../../repositories/shopping.repository.ts';
import {
  getShoppingCategoryLabel,
  getShoppingStrings,
  type ShoppingStrings,
} from './strings.ts';

/** Escapes text for safe interpolation into HTML text or attribute values. */
export function escapeShoppingHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Builds a DOM-safe id fragment from a category or slug-like string. */
export function shoppingIdFragment(value: string): string {
  const fragment = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return fragment === '' ? 'group' : fragment;
}

/** Formats an aggregated line's quantity + unit for display in the locale. */
export function formatShoppingItemQuantity(
  item: Pick<AggregatedShoppingItem, 'quantity' | 'unit'>,
  locale: LocaleCode,
): string {
  if (!Number.isFinite(item.quantity) || item.quantity <= 0) return '';
  const quantity = formatQuantity(item.quantity, locale);
  const unit = item.unit.trim();
  if (unit === '') return quantity;
  const localizedUnit = getUnitLabel(unit, locale);
  return `${quantity} ${localizedUnit === '' ? unit : localizedUnit}`;
}

export interface RenderShoppingListOptions {
  locale?: LocaleCode | string;
  /** Optional page heading override; defaults to the localized list title. */
  heading?: string;
}

function renderItem(
  item: AggregatedShoppingItem,
  categoryFragment: string,
  index: number,
  locale: LocaleCode,
): string {
  const inputId = `shopping-item-${categoryFragment}-${index}`;
  const lineIds = item.lineIds.map((id) => escapeShoppingHtml(id)).join(' ');
  const quantity = formatShoppingItemQuantity(item, locale);
  const checked = item.isPurchased ? ' checked' : '';
  const classes = item.isPurchased
    ? 'shopping-item shopping-item--purchased'
    : 'shopping-item';
  const quantitySpan =
    quantity === ''
      ? ''
      : `\n          <span class="item-quantity">${escapeShoppingHtml(quantity)}</span>`;
  return [
    `      <li class="${classes}" data-line-ids="${lineIds}">`,
    `        <label for="${inputId}">`,
    `          <input type="checkbox" id="${inputId}" name="${inputId}" value="${lineIds}"${checked}>`,
    `          <span class="item-name">${escapeShoppingHtml(item.name)}</span>${quantitySpan}`,
    `        </label>`,
    `      </li>`,
  ].join('\n');
}

/**
 * Renders the aggregated shopping list as a standalone HTML document with a
 * heading per category section and a labelled checkbox per aggregated line.
 */
export function renderShoppingListView(
  view: ShoppingListView,
  options: RenderShoppingListOptions = {},
): string {
  const locale = resolveLocaleCode(options.locale);
  const direction = getDirection(locale);
  const strings = getShoppingStrings(locale);
  const heading = options.heading ?? view.list.title ?? strings.listTitle;
  const lang = escapeShoppingHtml(locale);
  const parts: string[] = [];

  parts.push('<!doctype html>');
  parts.push(`<html lang="${lang}" dir="${direction}">`);
  parts.push('<head>');
  parts.push('  <meta charset="utf-8">');
  parts.push('  <meta name="viewport" content="width=device-width, initial-scale=1">');
  parts.push(`  <title>${escapeShoppingHtml(heading)} · ${escapeShoppingHtml(strings.brand)}</title>`);
  parts.push('</head>');
  parts.push(`<body lang="${lang}" dir="${direction}">`);
  parts.push(`<main id="shopping-list" data-list-id="${escapeShoppingHtml(view.list.id)}">`);
  parts.push(`  <h1>${escapeShoppingHtml(heading)}</h1>`);
  parts.push(
    `  <p class="shopping-summary" data-remaining="${view.totals.remaining}" data-purchased="${view.totals.purchased}">${escapeShoppingHtml(
      strings.remaining.replace('{count}', String(view.totals.remaining)),
    )}</p>`,
  );

  if (view.groups.length === 0) {
    parts.push(`  <p class="shopping-empty">${escapeShoppingHtml(strings.empty)}</p>`);
  } else {
    view.groups.forEach((group, groupIndex) => {
      const fragment = `${shoppingIdFragment(group.category)}-${groupIndex}`;
      const headingId = `shopping-category-${shoppingIdFragment(group.category)}`;
      const label = getShoppingCategoryLabel(group.category, strings);
      parts.push(
        `  <section class="shopping-group" data-category="${escapeShoppingHtml(group.category)}" aria-labelledby="${headingId}">`,
      );
      parts.push(`    <h2 id="${headingId}">${escapeShoppingHtml(label)}</h2>`);
      parts.push('    <ul class="shopping-items">');
      group.items.forEach((item, itemIndex) => {
        parts.push(renderItem(item, fragment, itemIndex, locale));
      });
      parts.push('    </ul>');
      parts.push('  </section>');
    });
  }

  parts.push('</main>');
  parts.push('</body>');
  parts.push('</html>');
  parts.push('');
  return parts.join('\n');
}

/** Convenience wrapper exposing the localized label lookup for callers. */
export function shoppingCategoryHeading(
  category: string,
  locale: LocaleCode,
  strings: ShoppingStrings = getShoppingStrings(locale),
): string {
  return getShoppingCategoryLabel(category, strings);
}
