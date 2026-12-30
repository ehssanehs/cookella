/**
 * `/[locale]/categories/[slug]` — localized food category page with a
 * sortable, paginated recipe list, related-category and country cross-links,
 * and an informative empty state when no recipes are published yet.
 *
 * Thin App Router page: loads data through the discovery service
 * (`loadCategoryPageData`). Unknown or inactive slugs produce a not-found
 * signal, which is translated into Next's 404 via `notFound()`. This file
 * issues no queries directly.
 */
import { notFound } from 'next/navigation';

import { EmptyState } from '../../../../components/discovery/EmptyState.tsx';
import { DiscoveryShell } from '../../../../components/discovery/DiscoveryShell.tsx';
import { Pagination } from '../../../../components/discovery/Pagination.tsx';
import { RecipeCard } from '../../../../components/discovery/RecipeCard.tsx';
import { withDiscoveryDatabase } from '../../../../server/db/discovery-database.ts';
import {
  buildCategoryHref,
  loadCategoryPageData,
  parseCategorySort,
  parsePageQuery,
  parsePageSizeQuery,
} from '../../../../server/domain/discovery/category-pages.ts';
import {
  formatDiscoveryMessage,
  getDiscoveryStrings,
} from '../../../../server/domain/discovery/dictionary.ts';
import { resolveLocaleCode } from '../../../../server/i18n/locale.ts';

export const dynamic = 'force-dynamic';

interface CategoryPageProps {
  params: Promise<{ locale: string; slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function CategoryPage({
  params,
  searchParams,
}: CategoryPageProps) {
  const [{ locale: rawLocale, slug }, query] = await Promise.all([
    params,
    searchParams,
  ]);
  const locale = resolveLocaleCode(rawLocale);
  const strings = getDiscoveryStrings(locale);
  const data = withDiscoveryDatabase((db) =>
    loadCategoryPageData(db, slug, {
      locale: rawLocale,
      page: parsePageQuery(query.page),
      pageSize: parsePageSizeQuery(query.pageSize),
      sort: parseCategorySort(query.sort),
    }),
  );
  if (data.status === 'not-found') notFound();

  const { category } = data;

  return (
    <DiscoveryShell
      locale={data.locale}
      direction={data.direction}
      strings={strings}
      title={category.name}
      subtitle={data.description}
    >
      <p>
        <a href={`/${locale}/categories`}>{strings['category.back']}</a>
      </p>

      <section aria-labelledby="category-related-categories-heading">
        <h2 id="category-related-categories-heading">
          {strings['category.relatedCategories']}
        </h2>
        {data.relatedCategories.length === 0 ? (
          <EmptyState
            locale={data.locale}
            messageKey="category.relatedCategoriesEmpty"
          />
        ) : (
          <ul
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '0.75rem',
              listStyle: 'none',
              margin: 0,
              padding: 0,
            }}
          >
            {data.relatedCategories.map((related) => (
              <li key={related.id}>
                <a
                  href={related.href}
                  title={related.relationLabel}
                  style={{
                    display: 'inline-block',
                    border: '1px solid #e4e4e7',
                    borderRadius: '999px',
                    paddingBlock: '0.25rem',
                    paddingInline: '0.75rem',
                    textDecoration: 'none',
                  }}
                >
                  <span>{related.name}</span>
                  <span
                    style={{
                      marginInlineStart: '0.4rem',
                      fontSize: '0.75rem',
                    }}
                  >
                    ({related.relationLabel})
                  </span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="category-related-countries-heading">
        <h2 id="category-related-countries-heading">
          {strings['category.relatedCountries']}
        </h2>
        {data.relatedCountries.length === 0 ? (
          <EmptyState
            locale={data.locale}
            messageKey="category.relatedCountriesEmpty"
          />
        ) : (
          <ul
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '0.75rem',
              listStyle: 'none',
              margin: 0,
              padding: 0,
            }}
          >
            {data.relatedCountries.map((country) => (
              <li key={country.id}>
                <a
                  href={country.href}
                  style={{
                    display: 'inline-block',
                    border: '1px solid #e4e4e7',
                    borderRadius: '999px',
                    paddingBlock: '0.25rem',
                    paddingInline: '0.75rem',
                    textDecoration: 'none',
                  }}
                >
                  {country.flagEmoji !== null ? (
                    <span aria-hidden="true">{country.flagEmoji} </span>
                  ) : null}
                  <span>{country.name}</span>
                  <span
                    style={{
                      marginInlineStart: '0.4rem',
                      fontSize: '0.75rem',
                    }}
                  >
                    (
                    {formatDiscoveryMessage(strings['categories.recipeCount'], {
                      count: country.recipeCount,
                    })}
                    )
                  </span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="category-recipes-heading">
        <h2 id="category-recipes-heading">
          {strings['category.recipesHeading']}
        </h2>
        <nav
          aria-label={strings['category.sortLabel']}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: '0.5rem',
            marginBlockEnd: '0.75rem',
          }}
        >
          <span>{strings['category.sortLabel']}:</span>
          {data.sortOptions.map((option) => (
            <a
              key={option.value}
              href={option.href}
              aria-current={option.active ? 'true' : undefined}
              style={{
                paddingBlock: '0.2rem',
                paddingInline: '0.6rem',
                border: '1px solid #d4d4d8',
                borderRadius: '0.375rem',
                textDecoration: 'none',
                fontWeight: option.active ? 700 : 400,
              }}
            >
              {option.label}
            </a>
          ))}
        </nav>
        <p aria-live="polite">
          {formatDiscoveryMessage(strings['recipes.total'], {
            count: data.recipes.total,
          })}
        </p>
        {data.recipes.rows.length === 0 ? (
          <EmptyState locale={data.locale} messageKey="category.recipesEmpty" />
        ) : (
          <ul
            style={{
              listStyle: 'none',
              margin: 0,
              padding: 0,
              display: 'grid',
              gap: '1rem',
              gridTemplateColumns: 'repeat(auto-fill, minmax(16rem, 1fr))',
            }}
          >
            {data.recipes.rows.map((recipe) => (
              <li key={recipe.id}>
                <RecipeCard
                  recipe={recipe}
                  locale={data.locale}
                  strings={strings}
                />
              </li>
            ))}
          </ul>
        )}
        <Pagination
          strings={strings}
          page={data.recipes.page}
          totalPages={data.recipes.totalPages}
          hrefForPage={(page) =>
            buildCategoryHref(locale, category.slug, {
              sort: data.sort,
              page,
            })
          }
          label={strings['category.recipesHeading']}
        />
      </section>
    </DiscoveryShell>
  );
}
