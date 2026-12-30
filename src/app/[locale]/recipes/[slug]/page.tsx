/**
 * `/[locale]/recipes/[slug]` — full localized recipe detail page.
 *
 * Thin App Router server component. All data loading, aggregation and
 * localization happen in the recipe detail service (`loadRecipeDetailPage`),
 * which composes `RecipeDetailRepository` and `buildRecipeViewModel`. This
 * file issues no SQL, imports no repository and renders only the plain
 * view-model it receives. Unknown or unpublished slugs produce a not-found
 * signal that is converted into Next's 404 via `notFound()`.
 *
 * Layout uses CSS logical properties only so Persian (`dir="rtl"`) mirrors
 * correctly. Serving scaling and metric/imperial swapping are handled by the
 * shared `IngredientList` client composite.
 */
import { notFound } from 'next/navigation';

import { IngredientList } from '../../../../components/recipes/IngredientList.tsx';
import { withDiscoveryDatabase } from '../../../../server/db/discovery-database.ts';
import {
  loadRecipeDetailPage,
  parseServingsQuery,
  parseUnitSystemQuery,
  type RecipeDetailPageData,
} from '../../../../server/domain/recipes/detail-page.ts';
import {
  formatRecipeDetailMessage,
  getRecipeDetailStrings,
} from '../../../../server/domain/recipes/detail-strings.ts';
import type {
  RecipeRatingView,
} from '../../../../server/domain/recipes/view-model.ts';
import { buildPageMetadata } from '../../../../server/domain/seo/index.ts';
import {
  formatNumber,
  resolveLocaleCode,
} from '../../../../server/i18n/locale.ts';

export const dynamic = 'force-dynamic';

interface RecipeDetailPageProps {
  params: Promise<{ locale: string; slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function decodeSlug(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function renderRating(
  data: RecipeDetailPageData,
  rating: RecipeRatingView,
): string {
  const locale = data.locale;
  const strings = data.strings;
  const average = formatNumber(rating.average, locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const countText =
    rating.count <= 0
      ? strings['rating.none']
      : rating.count === 1
        ? strings['rating.countOne']
        : formatRecipeDetailMessage(strings['rating.countMany'], {
            count: formatNumber(rating.count, locale),
          });
  return `${rating.dimension}:${average}:${countText}`;
}

export async function generateMetadata({ params }: RecipeDetailPageProps) {
  const { locale: rawLocale, slug } = await params;
  const decodedSlug = decodeSlug(slug);
  const data = withDiscoveryDatabase((db) =>
    loadRecipeDetailPage(db, decodedSlug, { locale: rawLocale }),
  );
  if (data.status === 'not-found') {
    return { title: 'Cookella', robots: { index: false, follow: false } };
  }
  const { viewModel } = data;
  const meta = buildPageMetadata({
    path: `/recipes/${encodeURIComponent(viewModel.slug)}`,
    locale: data.locale,
    title: viewModel.name,
    description:
      viewModel.description !== ''
        ? viewModel.description
        : data.strings['description.fallback'],
    type: 'recipe',
    image: viewModel.imageUrl,
    keywords: viewModel.tags.map((tag) => tag.name),
    publishedTime: viewModel.publishedAt,
    modifiedTime: viewModel.lastReviewedAt,
  });
  return {
    title: `${viewModel.name} — Cookella`,
    description: meta.description,
    alternates: meta.alternates,
    robots: meta.robots,
    openGraph: {
      type: 'article' as const,
      title: meta.title,
      description: meta.description,
      url: meta.canonical,
      locale: meta.openGraph.locale,
      siteName: meta.siteName,
      images: meta.openGraph.images,
    },
    twitter: {
      card: meta.twitter.card,
      title: meta.twitter.title,
      description: meta.twitter.description,
      images: meta.twitter.image === null ? undefined : [meta.twitter.image.url],
    },
  };
}

export default async function RecipeDetailPage({
  params,
  searchParams,
}: RecipeDetailPageProps) {
  const [{ locale: rawLocale, slug }, query] = await Promise.all([
    params,
    searchParams,
  ]);
  const locale = resolveLocaleCode(rawLocale);
  const strings = getRecipeDetailStrings(locale);
  const data = withDiscoveryDatabase((db) =>
    loadRecipeDetailPage(db, decodeSlug(slug), {
      locale: rawLocale,
      servings: parseServingsQuery(query.servings),
      unitSystem: parseUnitSystemQuery(query.units),
    }),
  );
  if (data.status === 'not-found') notFound();

  const { viewModel, ingredients, steps } = data;
  const description =
    viewModel.description !== ''
      ? viewModel.description
      : strings['description.fallback'];
  const originName =
    viewModel.origin.country?.name ?? viewModel.origin.region?.name ?? null;

  return (
    <article
      className="recipe-detail"
      dir={data.direction}
      lang={data.locale}
      data-recipe-detail="true"
      data-locale={data.locale}
      data-slug={viewModel.slug}
      aria-labelledby="recipe-title"
    >
      <header className="recipe-detail__header">
        <p className="recipe-detail__breadcrumb">
          <a href={`/${data.locale}/search`}>{strings['breadcrumb.recipes']}</a>
        </p>
        <h1 id="recipe-title" className="recipe-detail__title">
          {viewModel.name}
        </h1>
        {viewModel.isPremium ? (
          <p className="recipe-detail__premium" data-premium="true">
            {strings['premium.badge']}
          </p>
        ) : null}
        <p className="recipe-detail__description">{description}</p>
        <dl className="recipe-detail__meta">
          {originName !== null ? (
            <div className="recipe-detail__meta-item" data-meta="origin">
              <dt>{strings['origin.label']}</dt>
              <dd>{originName}</dd>
            </div>
          ) : null}
          {viewModel.category !== null ? (
            <div className="recipe-detail__meta-item" data-meta="category">
              <dt>{strings['category.label']}</dt>
              <dd>{viewModel.category.name}</dd>
            </div>
          ) : null}
          <div className="recipe-detail__meta-item" data-meta="difficulty">
            <dt>{strings['difficulty.label']}</dt>
            <dd>{viewModel.difficulty.label}</dd>
          </div>
          <div className="recipe-detail__meta-item" data-meta="times">
            <dt>{strings['times.label']}</dt>
            <dd>
              {viewModel.times.prepLabel} · {viewModel.times.cookLabel} ·{' '}
              {viewModel.times.totalLabel}
            </dd>
          </div>
          <div className="recipe-detail__meta-item" data-meta="servings">
            <dt>{strings['section.ingredients']}</dt>
            <dd>{viewModel.servingsLabel}</dd>
          </div>
        </dl>
        <p className="recipe-detail__cooking-cta">
          <a
            className="recipe-detail__cta"
            href={`/${data.locale}/cook/${encodeURIComponent(viewModel.slug)}`}
          >
            {strings['cookingMode.cta']}
          </a>{' '}
          <span className="recipe-detail__cooking-hint">
            {strings['cookingMode.hint']}
          </span>
        </p>
      </header>

      {viewModel.allergens.length > 0 ? (
        <aside
          className="recipe-detail__allergen-warning"
          role="note"
          data-allergen-warning="true"
          aria-labelledby="recipe-allergen-heading"
        >
          <h2 id="recipe-allergen-heading">{strings['allergen.heading']}</h2>
          <p className="recipe-detail__allergen-intro">
            {strings['allergen.intro']}
          </p>
          <ul className="recipe-detail__allergen-list">
            {viewModel.allergens.map((allergen) => (
              <li key={allergen.code} data-allergen-code={allergen.code}>
                {allergen.label}
              </li>
            ))}
          </ul>
          <p className="recipe-detail__allergen-disclaimer">
            {strings['allergen.disclaimer']}
          </p>
        </aside>
      ) : null}

      {viewModel.culturalBackground !== '' ? (
        <section
          className="recipe-detail__about"
          data-about="true"
          aria-labelledby="recipe-about-heading"
        >
          <h2 id="recipe-about-heading">
            {strings['section.culturalBackground']}
          </h2>
          <p className="recipe-detail__cultural-background">
            {viewModel.culturalBackground}
          </p>
        </section>
      ) : null}

      <IngredientList
        ingredients={ingredients.ingredients}
        baseServings={viewModel.baseServings}
        locale={data.locale}
        servings={viewModel.servings}
        unitSystem={ingredients.unitSystem}
      />

      <section
        className="recipe-detail__steps-section"
        data-steps="true"
        aria-labelledby="recipe-steps-heading"
      >
        <h2 id="recipe-steps-heading">{strings['section.steps']}</h2>
        {steps.length === 0 ? (
          <p className="recipe-detail__steps-empty">{strings['steps.empty']}</p>
        ) : (
          <ol className="recipe-detail__steps" aria-label={strings['steps.label']}>
            {steps.map((step) => (
              <li
                key={step.id}
                className="recipe-detail__step"
                data-step-position={step.position}
                data-step-duration={step.durationMinutes ?? ''}
              >
                <p className="recipe-detail__step-instruction">
                  {step.instruction}
                </p>
                {step.durationLabel !== null ? (
                  <p className="recipe-detail__step-duration">
                    {step.durationLabel}
                  </p>
                ) : null}
                {step.tip !== null ? (
                  <aside className="recipe-detail__step-tip">
                    <h3>{strings['step.tip']}</h3>
                    <p>{step.tip}</p>
                  </aside>
                ) : null}
                {step.safetyNote !== null ? (
                  <aside className="recipe-detail__step-safety" role="note">
                    <h3>{strings['step.safety']}</h3>
                    <p>{step.safetyNote}</p>
                  </aside>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </section>

      <section
        className="recipe-detail__nutrition"
        data-nutrition-panel="true"
        data-nutrition-accuracy={viewModel.nutrition.accuracy}
        data-selected-servings={viewModel.nutrition.selectedServings}
        aria-labelledby="recipe-nutrition-heading"
      >
        <h2 id="recipe-nutrition-heading">{strings['section.nutrition']}</h2>
        <p className="recipe-detail__nutrition-accuracy">
          {viewModel.nutrition.accuracyLabel}
        </p>
        {viewModel.nutrition.items.length === 0 ? (
          <p className="recipe-detail__nutrition-empty">—</p>
        ) : (
          <table className="recipe-detail__nutrition-table">
            <caption>{strings['nutrition.perServing']}</caption>
            <thead>
              <tr>
                <th scope="col">{strings['section.nutrition']}</th>
                <th scope="col">{strings['nutrition.perServing']}</th>
                <th scope="col">
                  {formatRecipeDetailMessage(strings['nutrition.total'], {
                    servings: formatNumber(
                      viewModel.nutrition.selectedServings,
                      data.locale,
                    ),
                  })}
                </th>
              </tr>
            </thead>
            <tbody>
              {viewModel.nutrition.items.map((item) => {
                const unit = item.unit === '' ? '' : ` ${item.unit}`;
                return (
                  <tr key={item.code} data-nutrient-code={item.code}>
                    <th scope="row">{item.label}</th>
                    <td data-nutrient-per-serving={item.perServing}>
                      {formatNumber(item.perServing, data.locale, {
                        maximumFractionDigits: 2,
                      })}
                      {unit}
                    </td>
                    <td data-nutrient-total={item.total}>
                      {formatNumber(item.total, data.locale, {
                        maximumFractionDigits: 2,
                      })}
                      {unit}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section
        className="recipe-detail__ratings"
        data-ratings="true"
        aria-labelledby="recipe-ratings-heading"
      >
        <h2 id="recipe-ratings-heading">{strings['section.ratings']}</h2>
        <div className="recipe-detail__rating-grid">
          {[viewModel.foodRating, viewModel.tutorialRating].map((rating) => {
            const average = formatNumber(rating.average, data.locale, {
              minimumFractionDigits: 1,
              maximumFractionDigits: 1,
            });
            const countText =
              rating.count <= 0
                ? strings['rating.none']
                : rating.count === 1
                  ? strings['rating.countOne']
                  : formatRecipeDetailMessage(strings['rating.countMany'], {
                      count: formatNumber(rating.count, data.locale),
                    });
            const heading =
              rating.dimension === 'food'
                ? strings['rating.foodHeading']
                : strings['rating.tutorialHeading'];
            return (
              <div
                key={rating.dimension}
                className="recipe-detail__rating"
                data-rating-dimension={rating.dimension}
                data-rating-average={rating.average}
                data-rating-count={rating.count}
                aria-label={renderRating(data, rating)}
              >
                <h3>{heading}</h3>
                <p className="recipe-detail__rating-score">
                  <span
                    className="recipe-detail__rating-average"
                    data-rating-average-value={rating.average}
                  >
                    {average}
                  </span>{' '}
                  <span className="recipe-detail__rating-out-of">
                    {strings['rating.outOf']}
                  </span>
                </p>
                <p
                  className="recipe-detail__rating-count"
                  data-rating-count-value={rating.count}
                >
                  {countText}
                </p>
              </div>
            );
          })}
        </div>
      </section>

      {viewModel.tags.length > 0 ? (
        <section
          className="recipe-detail__tags"
          data-tags="true"
          aria-labelledby="recipe-tags-heading"
        >
          <h2 id="recipe-tags-heading">{strings['section.tags']}</h2>
          <ul className="recipe-detail__tag-list">
            {viewModel.tags.map((tag) => (
              <li key={tag.id} data-tag-slug={tag.slug}>
                {tag.name}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <footer className="recipe-detail__footer">
        <p className="recipe-detail__source" data-source-attribution="true">
          <span className="recipe-detail__label">
            {strings['source.attributionLabel']}
          </span>
          : <span className="recipe-detail__source-text">{viewModel.sourceAttribution}</span>
        </p>
        {viewModel.sourceUrl !== null ? (
          <p className="recipe-detail__source-url">
            <a href={viewModel.sourceUrl} rel="noopener noreferrer">
              {viewModel.sourceUrl}
            </a>
          </p>
        ) : null}
        {viewModel.lastReviewedAtFormatted !== '' ? (
          <p
            className="recipe-detail__reviewed"
            data-last-reviewed={viewModel.lastReviewedAt ?? ''}
          >
            <span className="recipe-detail__label">
              {strings['reviewed.label']}
            </span>
            :{' '}
            <time dateTime={viewModel.lastReviewedAt ?? ''}>
              {viewModel.lastReviewedAtFormatted}
            </time>
          </p>
        ) : null}
      </footer>
    </article>
  );
}
