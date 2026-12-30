/**
 * Pure server-side HTML renderer for the interactive cooking-mode surface.
 *
 * The output is a complete, self-contained HTML document that mirrors the
 * markup produced by the React client component (`CookingMode.tsx`) and is
 * asserted directly in rendered-output tests. It is:
 *   - one step at a time, with previous/next navigation and clamped state,
 *   - keyboard operable: every action is a native `<button type="button">`
 *     and every ingredient toggle is a labelled native checkbox,
 *   - accessible: each control has an explicit accessible name, the progress
 *     indicator is a `role="progressbar"` with `aria-valuenow` / `aria-valuetext`,
 *     and timers announce state with `role="timer"` and `aria-live`,
 *   - local-asset only: the only external references are same-origin
 *     `/styles/cooking-mode.css`, with no remote URLs anywhere.
 *
 * All recipe and user-provided text is HTML-escaped.
 */
import {
  getDirection,
  resolveLocaleCode,
  type LocaleCode,
} from '../../i18n/locale.ts';
import { formatQuantityWithUnit } from '../units/conversion.ts';
import type { CookingRecipe, CookingStep } from './recipe.ts';
import {
  canGoNext,
  canGoPrevious,
  formatTimerSeconds,
  getProgressPercent,
  getStepTimer,
  getStepTimerId,
  type CookingSessionState,
  type CookingTimer,
} from './session.ts';
import {
  formatCookingMessage,
  getCookingStrings,
  type CookingStrings,
} from './strings.ts';

/** Escapes text for safe interpolation into HTML text or attribute values. */
export function escapeCookingHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function attr(value: unknown): string {
  return escapeCookingHtml(value);
}

function format(strings: CookingStrings, template: string, values: Record<string, string | number>): string {
  return escapeCookingHtml(formatCookingMessage(template, values));
}

function renderProgress(
  state: CookingSessionState,
  strings: CookingStrings,
): string {
  const percent = getProgressPercent(state);
  const progressText =
    state.totalSteps <= 0
      ? format(strings, strings.progressValue, { percent: 0 })
      : format(strings, strings.progressValue, { percent });
  const counter =
    state.totalSteps <= 0
      ? ''
      : `\n      <p class="cooking-mode__counter">${format(strings, strings.stepCounter, {
          current: state.currentStepIndex + 1,
          total: state.totalSteps,
        })}</p>`;
  return [
    '    <section class="cooking-mode__progress-section">',
    `      <div class="cooking-mode__progress" role="progressbar" aria-label="${attr(strings.progressLabel)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-valuetext="${progressText}">`,
    `        <div class="cooking-mode__progress-bar" style="inline-size: ${percent}%"></div>`,
    '      </div>',
    counter.trim() === '' ? null : counter.replace(/^\n/, ''),
    '    </section>',
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

function timerActionButton(
  action: string,
  label: string,
  visible: string,
  timerId: string,
  primary = false,
): string {
  const classes = primary
    ? 'cooking-mode__button cooking-mode__button--primary'
    : 'cooking-mode__button';
  return `        <button type="button" class="${classes}" data-action="${attr(action)}" data-timer-id="${attr(timerId)}" aria-label="${attr(label)}">${escapeCookingHtml(visible)}</button>`;
}

function renderTimer(
  step: CookingStep,
  timer: CookingTimer | null,
  strings: CookingStrings,
): string {
  if (step.durationMinutes === null) return '';
  const stepNumber = step.position;
  const timerId = getStepTimerId(step.id);
  const timerLabel = format(strings, strings.timerLabel, { number: stepNumber });
  const durationSeconds = step.durationMinutes * 60;
  const remaining = timer === null ? durationSeconds : timer.remainingSeconds;
  const status = timer === null ? 'idle' : timer.status;
  const buttons: string[] = [];

  if (status === 'idle') {
    buttons.push(
      timerActionButton(
        'timer-start',
        formatCookingMessage(strings.timerStartLabel, { number: stepNumber }),
        strings.timerStart,
        timerId,
        true,
      ),
    );
  } else if (status === 'running') {
    buttons.push(
      timerActionButton(
        'timer-pause',
        formatCookingMessage(strings.timerPauseLabel, { number: stepNumber }),
        strings.timerPause,
        timerId,
        true,
      ),
      timerActionButton(
        'timer-reset',
        formatCookingMessage(strings.timerResetLabel, { number: stepNumber }),
        strings.timerReset,
        timerId,
      ),
    );
  } else if (status === 'paused') {
    buttons.push(
      timerActionButton(
        'timer-resume',
        formatCookingMessage(strings.timerResumeLabel, { number: stepNumber }),
        strings.timerResume,
        timerId,
        true,
      ),
      timerActionButton(
        'timer-reset',
        formatCookingMessage(strings.timerResetLabel, { number: stepNumber }),
        strings.timerReset,
        timerId,
      ),
    );
  } else {
    buttons.push(
      timerActionButton(
        'timer-reset',
        formatCookingMessage(strings.timerResetLabel, { number: stepNumber }),
        strings.timerReset,
        timerId,
      ),
    );
  }

  const finished = status === 'done'
    ? `\n      <p class="cooking-mode__timer-done" role="status">${format(strings, strings.timersFinished, { number: stepNumber })}</p>`
    : '';

  return [
    '    <section class="cooking-mode__timer-panel" aria-label="' + attr(strings.timerHeading) + '">',
    `      <p class="cooking-mode__timer" role="timer" aria-live="polite" aria-label="${timerLabel}">${escapeCookingHtml(formatTimerSeconds(remaining))}</p>${finished}`,
    '      <div class="cooking-mode__actions">',
    ...buttons,
    '      </div>',
    '    </section>',
  ].join('\n');
}

function renderStep(
  recipe: CookingRecipe,
  state: CookingSessionState,
  strings: CookingStrings,
): string {
  if (recipe.steps.length === 0) {
    return `    <section class="cooking-mode__step-panel">\n      <p>${escapeCookingHtml(strings.noSteps)}</p>\n    </section>`;
  }
  const index = Math.min(Math.max(state.currentStepIndex, 0), recipe.steps.length - 1);
  const step = recipe.steps[index];
  if (step === undefined) return '';
  const timer = getStepTimer(state, step.id);
  const parts: string[] = [];
  parts.push('    <section class="cooking-mode__step-panel" aria-labelledby="cooking-step-heading">');
  parts.push(
    `      <h2 id="cooking-step-heading">${format(strings, strings.stepHeading, { number: step.position })}</h2>`,
  );
  parts.push(`      <p class="cooking-mode__step">${escapeCookingHtml(step.instruction)}</p>`);
  if (step.durationMinutes !== null) {
    parts.push(
      `      <p class="cooking-mode__duration">${format(strings, strings.duration, { minutes: step.durationMinutes })}</p>`,
    );
  }
  if (step.tip !== null) {
    parts.push(
      '      <aside class="cooking-mode__tip">',
      `        <h3>${escapeCookingHtml(strings.tipHeading)}</h3>`,
      `        <p>${escapeCookingHtml(step.tip)}</p>`,
      '      </aside>',
    );
  }
  if (step.safetyNote !== null) {
    parts.push(
      '      <aside class="cooking-mode__safety" role="note">',
      `        <h3>${escapeCookingHtml(strings.safetyHeading)}</h3>`,
      `        <p>${escapeCookingHtml(step.safetyNote)}</p>`,
      '      </aside>',
    );
  }
  parts.push('    </section>');
  const timerHtml = renderTimer(step, timer, strings);
  if (timerHtml !== '') parts.push(timerHtml);
  return parts.join('\n');
}

function renderIngredients(
  recipe: CookingRecipe,
  state: CookingSessionState,
  strings: CookingStrings,
  locale: LocaleCode,
): string {
  const checked = new Set(state.checkedIngredientIds);
  const items = recipe.ingredients.map((ingredient, index) => {
    const inputId = `cooking-ingredient-${index + 1}`;
    const isChecked = checked.has(ingredient.id) ? ' checked' : '';
    const quantity = formatQuantityWithUnit(ingredient.quantity, ingredient.unit, locale);
    const optional = ingredient.optional
      ? ` <span class="cooking-mode__optional">(${escapeCookingHtml(strings.optional)})</span>`
      : '';
    const quantitySpan = quantity === ''
      ? ''
      : ` <span class="cooking-mode__ingredient-quantity">${escapeCookingHtml(quantity)}</span>`;
    const note = ingredient.note === null
      ? ''
      : ` <span class="cooking-mode__ingredient-note">${escapeCookingHtml(ingredient.note)}</span>`;
    return [
      '        <li>',
      `          <input type="checkbox" id="${inputId}" name="checked-ingredients" value="${attr(ingredient.id)}" aria-label="${attr(ingredient.name)}"${isChecked}>`,
      `          <label for="${inputId}"><span class="cooking-mode__ingredient-name">${escapeCookingHtml(ingredient.name)}</span>${quantitySpan}${optional}${note}</label>`,
      '        </li>',
    ].join('\n');
  });
  return [
    '    <section class="cooking-mode__ingredients" aria-labelledby="cooking-ingredients-heading">',
    `      <h2 id="cooking-ingredients-heading">${escapeCookingHtml(strings.ingredientsHeading)}</h2>`,
    `      <ul class="cooking-mode__checklist" aria-label="${attr(strings.ingredientChecklistLabel)}">`,
    ...items,
    '      </ul>',
    '    </section>',
  ].join('\n');
}

function renderNavigation(
  state: CookingSessionState,
  strings: CookingStrings,
): string {
  const prevDisabled = canGoPrevious(state) ? '' : ' aria-disabled="true"';
  const nextDisabled = canGoNext(state) ? '' : ' aria-disabled="true"';
  return [
    `    <nav class="cooking-mode__actions" aria-label="${attr(strings.navigationLabel)}">`,
    `      <button type="button" class="cooking-mode__button" data-action="previous" aria-label="${attr(strings.previousStep)}"${prevDisabled}>${escapeCookingHtml(strings.previousStep)}</button>`,
    `      <button type="button" class="cooking-mode__button cooking-mode__button--primary" data-action="next" aria-label="${attr(strings.nextStep)}"${nextDisabled}>${escapeCookingHtml(strings.nextStep)}</button>`,
    '    </nav>',
  ].join('\n');
}

/**
 * Renders the full cooking-mode document for `recipe` at the session's
 * current step.
 */
export function renderCookingModeView(
  recipe: CookingRecipe,
  state: CookingSessionState,
): string {
  const locale = resolveLocaleCode(recipe.locale);
  const direction = getDirection(locale);
  const strings = getCookingStrings(locale);
  const backHref = `/${locale}/recipes/${encodeURIComponent(recipe.slug)}`;
  const title = escapeCookingHtml(recipe.title);
  return [
    '<!doctype html>',
    `<html lang="${locale}" dir="${direction}">`,
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${escapeCookingHtml(strings.documentTitle)} — ${title} — ${escapeCookingHtml(strings.brand)}</title>`,
    '  <link rel="stylesheet" href="/styles/cooking-mode.css">',
    '</head>',
    '<body>',
    `  <main class="cooking-mode" data-cooking-surface="true" data-recipe-slug="${attr(recipe.slug)}" data-locale="${locale}">`,
    '    <header class="cooking-mode__header">',
    `      <p><a href="${attr(backHref)}">${escapeCookingHtml(strings.backToRecipe)}</a></p>`,
    `      <h1>${title}</h1>`,
    '    </header>',
    renderProgress(state, strings),
    renderStep(recipe, state, strings),
    renderNavigation(state, strings),
    renderIngredients(recipe, state, strings, locale),
    '  </main>',
    '  <script src="/scripts/cooking-mode.js" defer></script>',
    '</body>',
    '</html>',
  ].join('\n');
}

export { getStepTimerId };
