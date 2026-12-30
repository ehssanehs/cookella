/**
 * Pure server-side HTML renderer for the public recipe detail page.
 *
 * Mirrors the markup rendered by `src/app/[locale]/recipes/[slug]/page.tsx`
 * and is asserted directly in rendered-output tests:
 *   - the root carries `lang`, `dir`, `data-locale` and `data-slug`,
 *   - the allergen warning block (`data-allergen-warning="true"`) is emitted
 *     only when the view-model has at least one allergen,
 *   - both independent rating dimensions (`food` and `tutorial`) render with
 *     their average and count exposed as visible text and `data-*` values,
 *   - the nutrition panel lists per-serving and total values for the selected
 *     serving count with the accuracy label,
 *   - the method lists steps in order with durations, tips and safety notes,
 *   - tags, source attribution and the last-reviewed date are present,
 *   - the ingredient list is rendered by the shared
 *     `renderIngredientListView` composite (scaling + unit conversion controls).
 *
 * All recipe and user-provided text is HTML-escaped. No database access, no
 * network access and no remote assets exist in this module.
 */
import { formatNumber } from '../../i18n/locale.ts';
import type {
  RecipeDetailPageData,
} from './detail-page.ts';
import {
  formatRecipeDetailMessage,
  type RecipeDetailStrings,
} from './detail-strings.ts';
import { renderIngredientListView } from './ingredient-list-render.ts';
import type {
  RecipeFlagView,
  RecipeNutrientView,
  RecipeRatingView,
} from './view-model.ts';
import type { RecipeStepView } from './detail-page.ts';

/** Escapes text for safe interpolation into HTML text or attribute values. */
export function escapeRecipeDetailHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function esc(value: unknown): string {
  return escapeRecipeDetailHtml(value);
}

function msg(
  strings: RecipeDetailStrings,
  template: string,
  vars: Record<string, string | number> = {},
): string {
  return esc(formatRecipeDetailMessage(template, vars));
}

function renderAllergenWarning(
  allergens: readonly RecipeFlagView[],
  strings: RecipeDetailStrings,
): string {
  if (allergens.length === 0) return '';
  const items = allergens
    .map(
      (allergen) =>
        `      <li data-allergen-code="${esc(allergen.code)}">${esc(allergen.label)}</li>`,
    )
    .join('\n');
  return [
    '<aside class="recipe-detail__allergen-warning" role="note" data-allergen-warning="true" aria-labelledby="recipe-allergen-heading">',
    `  <h2 id="recipe-allergen-heading">${esc(strings['allergen.heading'])}</h2>`,
    `  <p class="recipe-detail__allergen-intro">${esc(strings['allergen.intro'])}</p>`,
    '  <ul class="recipe-detail__allergen-list">',
    items,
    '  </ul>',
    `  <p class="recipe-detail__allergen-disclaimer">${esc(strings['allergen.disclaimer'])}</p>`,
    '</aside>',
  ].join('\n');
}

function formatRatingCount(
  rating: RecipeRatingView,
  locale: string,
  strings: RecipeDetailStrings,
): string {
  if (rating.count <= 0) return strings['rating.none'];
  if (rating.count === 1) return strings['rating.countOne'];
  const count = formatNumber(rating.count, locale);
  return formatRecipeDetailMessage(strings['rating.countMany'], { count });
}

function renderRatingBlock(
  rating: RecipeRatingView,
  locale: string,
  strings: RecipeDetailStrings,
): string {
  const average = formatNumber(rating.average, locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const heading =
    rating.dimension === 'food'
      ? strings['rating.foodHeading']
      : strings['rating.tutorialHeading'];
  const countText = formatRatingCount(rating, locale, strings);
  const parts: string[] = [];
  parts.push(
    `    <div class="recipe-detail__rating" data-rating-dimension="${esc(rating.dimension)}" data-rating-average="${esc(rating.average)}" data-rating-count="${esc(rating.count)}">`,
  );
  parts.push(`      <h3>${esc(heading)}</h3>`);
  parts.push(
    `      <p class="recipe-detail__rating-score"><span class="recipe-detail__rating-average" data-rating-average-value="${esc(rating.average)}">${esc(average)}</span> <span class="recipe-detail__rating-out-of">${esc(strings['rating.outOf'])}</span></p>`,
  );
  parts.push(
    `      <p class="recipe-detail__rating-count" data-rating-count-value="${esc(rating.count)}">${esc(countText)}</p>`,
  );
  if (rating.distributionTotal > 0) {
    const bars = ([5, 4, 3, 2, 1] as const)
      .map((stars) => {
        const count = rating.distribution[stars];
        const label = formatRecipeDetailMessage(
          strings['rating.distributionLabel'],
          { count: formatNumber(count, locale), stars: formatNumber(stars, locale) },
        );
        return `        <li data-rating-star="${stars}" data-rating-star-count="${count}" aria-label="${esc(label)}">${esc(label)}</li>`;
      })
      .join('\n');
    parts.push(
      `      <ul class="recipe-detail__rating-distribution" aria-label="${esc(strings['rating.distributionLabel'].replace('{count} ', '').replace('{stars}', '').trim())}">`,
    );
    parts.push(bars);
    parts.push('      </ul>');
  }
  parts.push('    </div>');
  return parts.join('\n');
}

function renderRatings(
  data: RecipeDetailPageData,
): string {
  const { viewModel, locale, strings } = data;
  return [
    '<section class="recipe-detail__ratings" data-ratings="true" aria-labelledby="recipe-ratings-heading">',
    `  <h2 id="recipe-ratings-heading">${esc(strings['section.ratings'])}</h2>`,
    '  <div class="recipe-detail__rating-grid">',
    renderRatingBlock(viewModel.foodRating, locale, strings),
    renderRatingBlock(viewModel.tutorialRating, locale, strings),
    '  </div>',
    '</section>',
  ].join('\n');
}

function renderNutrientRow(
  item: RecipeNutrientView,
  locale: string,
): string {
  const perServing = formatNumber(item.perServing, locale, {
    maximumFractionDigits: 2,
  });
  const total = formatNumber(item.total, locale, { maximumFractionDigits: 2 });
  const unit = item.unit === '' ? '' : ` ${item.unit}`;
  return [
    `        <tr data-nutrient-code="${esc(item.code)}">`,
    `          <th scope="row">${esc(item.label)}</th>`,
    `          <td data-nutrient-per-serving="${esc(item.perServing)}">${esc(perServing)}${esc(unit)}</td>`,
    `          <td data-nutrient-total="${esc(item.total)}">${esc(total)}${esc(unit)}</td>`,
    '        </tr>',
  ].join('\n');
}

function renderNutrition(data: RecipeDetailPageData): string {
  const { viewModel, locale, strings } = data;
  const nutrition = viewModel.nutrition;
  const servings = formatNumber(nutrition.selectedServings, locale);
  const rows = nutrition.items.map((item) => renderNutrientRow(item, locale)).join('\n');
  const body =
    nutrition.items.length === 0
      ? '      <p class="recipe-detail__nutrition-empty">—</p>'
      : [
          '      <table class="recipe-detail__nutrition-table">',
          `        <caption>${esc(strings['nutrition.perServing'])}</caption>`,
          '        <thead>',
          '          <tr>',
          `            <th scope="col">${esc(strings['section.nutrition'])}</th>`,
          `            <th scope="col">${esc(strings['nutrition.perServing'])}</th>`,
          `            <th scope="col">${msg(strings, strings['nutrition.total'], { servings })}</th>`,
          '          </tr>',
          '        </thead>',
          '        <tbody>',
          rows,
          '        </tbody>',
          '      </table>',
        ].join('\n');
  return [
    `<section class="recipe-detail__nutrition" data-nutrition-panel="true" data-nutrition-accuracy="${esc(nutrition.accuracy)}" data-selected-servings="${esc(nutrition.selectedServings)}" aria-labelledby="recipe-nutrition-heading">`,
    `  <h2 id="recipe-nutrition-heading">${esc(strings['section.nutrition'])}</h2>`,
    `  <p class="recipe-detail__nutrition-accuracy">${esc(nutrition.accuracyLabel)}</p>`,
    body,
    '</section>',
  ].join('\n');
}

function renderSteps(steps: readonly RecipeStepView[], strings: RecipeDetailStrings): string {
  const heading = `  <h2 id="recipe-steps-heading">${esc(strings['section.steps'])}</h2>`;
  if (steps.length === 0) {
    return [
      '<section class="recipe-detail__steps-section" data-steps="true" aria-labelledby="recipe-steps-heading">',
      heading,
      `  <p class="recipe-detail__steps-empty">${esc(strings['steps.empty'])}</p>`,
      '</section>',
    ].join('\n');
  }
  const items = steps
    .map((step) => {
      const parts: string[] = [];
      parts.push(`    <li class="recipe-detail__step" data-step-position="${esc(step.position)}" data-step-duration="${step.durationMinutes === null ? '' : esc(step.durationMinutes)}">`);
      parts.push(`      <p class="recipe-detail__step-instruction">${esc(step.instruction)}</p>`);
      if (step.durationLabel !== null) {
        parts.push(`      <p class="recipe-detail__step-duration">${esc(step.durationLabel)}</p>`);
      }
      if (step.tip !== null) {
        parts.push(
          `      <aside class="recipe-detail__step-tip"><h3>${esc(strings['step.tip'])}</h3><p>${esc(step.tip)}</p></aside>`,
        );
      }
      if (step.safetyNote !== null) {
        parts.push(
          `      <aside class="recipe-detail__step-safety" role="note"><h3>${esc(strings['step.safety'])}</h3><p>${esc(step.safetyNote)}</p></aside>`,
        );
      }
      parts.push('    </li>');
      return parts.join('\n');
    })
    .join('\n');
  return [
    '<section class="recipe-detail__steps-section" data-steps="true" aria-labelledby="recipe-steps-heading">',
    heading,
    `  <ol class="recipe-detail__steps" aria-label="${esc(strings['steps.label'])}">`,
    items,
    '  </ol>',
    '</section>',
  ].join('\n');
}

function renderTags(data: RecipeDetailPageData): string {
  const { viewModel, strings } = data;
  if (viewModel.tags.length === 0) return '';
  const items = viewModel.tags
    .map(
      (tag) =>
        `    <li data-tag-slug="${esc(tag.slug)}">${esc(tag.name)}</li>`,
    )
    .join('\n');
  return [
    '<section class="recipe-detail__tags" data-tags="true" aria-labelledby="recipe-tags-heading">',
    `  <h2 id="recipe-tags-heading">${esc(strings['section.tags'])}</h2>`,
    '  <ul class="recipe-detail__tag-list">',
    items,
    '  </ul>',
    '</section>',
  ].join('\n');
}

function renderSource(data: RecipeDetailPageData): string {
  const { viewModel, strings } = data;
  const parts: string[] = [];
  parts.push('<footer class="recipe-detail__footer">');
  parts.push(
    `  <p class="recipe-detail__source" data-source-attribution="true"><span class="recipe-detail__label">${esc(strings['source.attributionLabel'])}</span>: <span class="recipe-detail__source-text">${esc(viewModel.sourceAttribution)}</span></p>`,
  );
  if (viewModel.sourceUrl !== null) {
    parts.push(
      `  <p class="recipe-detail__source-url"><a href="${esc(viewModel.sourceUrl)}" rel="noopener noreferrer">${esc(viewModel.sourceUrl)}</a></p>`,
    );
  }
  if (viewModel.lastReviewedAtFormatted !== '') {
    parts.push(
      `  <p class="recipe-detail__reviewed" data-last-reviewed="${esc(viewModel.lastReviewedAt ?? '')}"><span class="recipe-detail__label">${esc(strings['reviewed.label'])}</span>: <time datetime="${esc(viewModel.lastReviewedAt ?? '')}">${esc(viewModel.lastReviewedAtFormatted)}</time></p>`,
    );
  }
  parts.push('</footer>');
  return parts.join('\n');
}

function renderMetaRow(
  label: string,
  value: string,
  dataAttribute: string,
): string {
  return `      <div class="recipe-detail__meta-item" ${dataAttribute}><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
}

function renderHeader(data: RecipeDetailPageData): string {
  const { viewModel, locale, strings } = data;
  const originName = viewModel.origin.country?.name ?? viewModel.origin.region?.name ?? '';
  const parts: string[] = [];
  parts.push('<header class="recipe-detail__header">');
  parts.push(
    `  <p class="recipe-detail__breadcrumb"><a href="/${esc(locale)}/search">${esc(strings['breadcrumb.recipes'])}</a></p>`,
  );
  parts.push(
    `  <h1 class="recipe-detail__title">${esc(viewModel.name)}</h1>`,
  );
  if (viewModel.isPremium) {
    parts.push(
      `  <p class="recipe-detail__premium" data-premium="true">${esc(strings['premium.badge'])}</p>`,
    );
  }
  const description =
    viewModel.description !== ''
      ? viewModel.description
      : strings['description.fallback'];
  parts.push(`  <p class="recipe-detail__description">${esc(description)}</p>`);
  parts.push('  <dl class="recipe-detail__meta">');
  if (originName !== '') {
    parts.push(
      renderMetaRow(strings['origin.label'], originName, 'data-meta="origin"'),
    );
  }
  if (viewModel.category !== null) {
    parts.push(
      renderMetaRow(
        strings['category.label'],
        viewModel.category.name,
        'data-meta="category"',
      ),
    );
  }
  parts.push(
    renderMetaRow(
      strings['difficulty.label'],
      viewModel.difficulty.label,
      'data-meta="difficulty"',
    ),
  );
  parts.push(
    renderMetaRow(
      strings['times.label'],
      `${viewModel.times.prepLabel} · ${viewModel.times.cookLabel} · ${viewModel.times.totalLabel}`,
      'data-meta="times"',
    ),
  );
  parts.push(
    `      <div class="recipe-detail__meta-item" data-meta="servings"><dt>${esc(strings['section.ingredients'])}</dt><dd>${esc(viewModel.servingsLabel)}</dd></div>`,
  );
  parts.push('  </dl>');
  parts.push(
    `  <p class="recipe-detail__cooking-cta"><a class="recipe-detail__cta" href="/${esc(locale)}/cook/${esc(viewModel.slug)}">${esc(strings['cookingMode.cta'])}</a> <span class="recipe-detail__cooking-hint">${esc(strings['cookingMode.hint'])}</span></p>`,
  );
  parts.push('</header>');
  return parts.join('\n');
}

function renderAbout(data: RecipeDetailPageData): string {
  const { viewModel, strings } = data;
  if (viewModel.culturalBackground === '') return '';
  return [
    '<section class="recipe-detail__about" data-about="true" aria-labelledby="recipe-about-heading">',
    `  <h2 id="recipe-about-heading">${esc(strings['section.culturalBackground'])}</h2>`,
    `  <p class="recipe-detail__cultural-background">${esc(viewModel.culturalBackground)}</p>`,
    '</section>',
  ].join('\n');
}

/**
 * Renders the complete recipe detail page fragment for `data`. The root
 * carries `lang` and `dir` so Persian output is right-to-left even when the
 * fragment is embedded in a larger document.
 */
export function renderRecipeDetailView(data: RecipeDetailPageData): string {
  const { viewModel, locale, direction, strings } = data;
  return [
    `<article class="recipe-detail" dir="${esc(direction)}" lang="${esc(locale)}" data-recipe-detail="true" data-locale="${esc(locale)}" data-slug="${esc(viewModel.slug)}" aria-labelledby="recipe-title">`,
    renderHeader(data),
    renderAllergenWarning(viewModel.allergens, strings),
    renderAbout(data),
    renderIngredientListView(data.ingredients),
    renderSteps(data.steps, strings),
    renderNutrition(data),
    renderRatings(data),
    renderTags(data),
    renderSource(data),
    '</article>',
  ]
    .filter((part) => part !== '')
    .join('\n');
}
