/**
 * Pure server-side HTML renderer for the recipe ingredient-list composite.
 *
 * The markup mirrors `src/components/recipes/IngredientList.tsx` and is
 * asserted directly in rendered-output tests:
 *   - every control is a native `<button type="button">` with a localized
 *     accessible name from the dictionary,
 *   - the servings stepper exposes `data-servings` and the unit toggle uses
 *     `aria-pressed`,
 *   - every ingredient line is an `<li>` with an `aria-label` and an
 *     always-numeric `data-quantity` attribute, plus `data-unit`,
 *     `data-convertible`, `data-count-based` and `data-unmeasured` hooks,
 *   - the root carries `lang` and `dir` for the active locale and uses CSS
 *     logical properties only in the companion stylesheet.
 *
 * All recipe text is HTML-escaped. No remote assets or database access exist
 * anywhere in this module.
 */
import { getDirection } from '../../i18n/locale.ts';
import { formatQuantity } from '../units/conversion.ts';
import {
  canDecreaseServings,
  canIncreaseServings,
  MAX_SERVINGS,
  MIN_SERVINGS,
  type IngredientListLine,
  type IngredientListState,
} from './ingredient-list.ts';
import {
  formatIngredientListMessage,
  getIngredientListStrings,
  type IngredientListStrings,
} from './ingredient-list-strings.ts';

/** Escapes text for safe interpolation into HTML text or attribute values. */
export function escapeIngredientListHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function esc(value: unknown): string {
  return escapeIngredientListHtml(value);
}

function bool(value: boolean): string {
  return value ? 'true' : 'false';
}

function renderControls(
  state: IngredientListState,
  strings: IngredientListStrings,
): string {
  const servingsDisplay = formatQuantity(state.servings, state.locale);
  const atMin = !canDecreaseServings(state);
  const atMax = !canIncreaseServings(state);
  const metricActive = state.unitSystem === 'metric';
  const imperialActive = state.unitSystem === 'imperial';
  const decreaseDisabled = atMin ? ' disabled aria-disabled="true"' : '';
  const increaseDisabled = atMax ? ' disabled aria-disabled="true"' : '';

  return [
    '  <div class="ingredient-list__controls" role="group" aria-label="' +
      esc(strings.controlsLabel) + '">',
    '    <div class="ingredient-list__stepper" role="group" aria-label="' +
      esc(strings.servingsLabel) + '">',
    `      <button type="button" class="ingredient-list__button ingredient-list__step-button" data-action="decrease-servings" aria-label="${esc(strings.decreaseServings)}"${decreaseDisabled}>−</button>`,
    `      <output class="ingredient-list__servings" aria-live="polite" aria-label="${esc(strings.servingsLabel)}" data-servings="${state.servings}" data-min-servings="${MIN_SERVINGS}" data-max-servings="${MAX_SERVINGS}">${esc(formatIngredientListMessage(strings.servingsValue, { count: servingsDisplay }))}</output>`,
    `      <button type="button" class="ingredient-list__button ingredient-list__step-button" data-action="increase-servings" aria-label="${esc(strings.increaseServings)}"${increaseDisabled}>+</button>`,
    '    </div>',
    '    <div class="ingredient-list__unit-toggle" role="group" aria-label="' +
      esc(strings.unitSystemLabel) + '">',
    `      <button type="button" class="ingredient-list__button ingredient-list__unit-button${metricActive ? ' is-active' : ''}" data-action="set-unit-system" data-unit-system="metric" aria-pressed="${bool(metricActive)}" aria-label="${esc(strings.unitSystemMetricLabel)}">${esc(strings.unitSystemMetric)}</button>`,
    `      <button type="button" class="ingredient-list__button ingredient-list__unit-button${imperialActive ? ' is-active' : ''}" data-action="set-unit-system" data-unit-system="imperial" aria-pressed="${bool(imperialActive)}" aria-label="${esc(strings.unitSystemImperialLabel)}">${esc(strings.unitSystemImperial)}</button>`,
    '    </div>',
    '  </div>',
  ].join('\n');
}

function renderLine(
  line: IngredientListLine,
  strings: IngredientListStrings,
): string {
  const parts: string[] = [];
  parts.push(
    `    <li class="ingredient-list__item" data-ingredient-id="${esc(line.id)}" data-quantity="${esc(line.quantityAttribute)}" data-unit="${esc(line.unit)}" data-convertible="${bool(line.convertible)}" data-count-based="${bool(line.countBased)}" data-unmeasured="${bool(line.unmeasured)}" aria-label="${esc(line.accessibleLabel)}">`,
  );
  parts.push(`      <span class="ingredient-list__name">${esc(line.name)}</span>`);
  if (line.unmeasured) {
    parts.push(
      `      <span class="ingredient-list__quantity ingredient-list__quantity--to-taste">${esc(strings.toTaste)}</span>`,
    );
  } else {
    parts.push(
      `      <span class="ingredient-list__quantity" data-display-quantity="${esc(line.displayQuantity)}">${esc(line.displayQuantity)}</span>`,
    );
    if (line.unitLabel !== '') {
      parts.push(
        `      <span class="ingredient-list__unit" data-unit-label="true">${esc(line.unitLabel)}</span>`,
      );
    }
  }
  if (line.optional) {
    parts.push(
      `      <span class="ingredient-list__optional">(${esc(strings.optional)})</span>`,
    );
  }
  if (line.note !== null) {
    parts.push(`      <span class="ingredient-list__note">${esc(line.note)}</span>`);
  }
  parts.push('    </li>');
  return parts.join('\n');
}

/**
 * Renders the complete ingredient-list section for `state`. The root carries
 * `lang` and `dir`, so Persian output is right-to-left even when the fragment
 * is embedded in a larger document.
 */
export function renderIngredientListView(state: IngredientListState): string {
  const locale = state.locale;
  const direction = getDirection(locale);
  const strings = getIngredientListStrings(locale);
  const lines = state.lines;

  const itemsHtml = lines.length === 0
    ? `    <p class="ingredient-list__empty">${esc(strings.noIngredients)}</p>`
    : `    <ul class="ingredient-list__items" aria-label="${esc(strings.listLabel)}">\n${lines
        .map((line) => renderLine(line, strings))
        .join('\n')}\n    </ul>`;

  return [
    `<section class="ingredient-list" dir="${direction}" lang="${locale}" data-ingredient-list="true" data-locale="${locale}" data-unit-system="${state.unitSystem}" data-servings="${state.servings}" data-base-servings="${state.baseServings}" aria-labelledby="ingredient-list-heading">`,
    `  <h2 id="ingredient-list-heading" class="ingredient-list__heading">${esc(strings.heading)}</h2>`,
    renderControls(state, strings),
    itemsHtml,
    '</section>',
  ].join('\n');
}

export { getIngredientListStrings };
