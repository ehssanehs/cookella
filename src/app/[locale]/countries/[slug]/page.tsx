/**
 * `/[locale]/countries/[slug]` — localized country page with cultural
 * background, related regions/countries and a paginated recipe list.
 *
 * Thin App Router page: loads data through the discovery service
 * (`loadCountryPageData`). Unknown or inactive slugs produce a not-found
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
  loadCountryPageData,
  pageHref,
  parsePageQuery,
  parsePageSizeQuery,
} from '../../../../server/domain/discovery/country-region-pages.ts';
import {
  formatDiscoveryMessage,
  getDiscoveryStrings,
} from '../../../../server/domain/discovery/dictionary.ts';
import { resolveLocaleCode } from '../../../../server/i18n/locale.ts';

export const dynamic = 'force-dynamic';

interface CountryPageProps {
  params: Promise<{ locale: string; slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function CountryPage({
  params,
  searchParams,
}: CountryPageProps) {
  const [{ locale: rawLocale, slug }, query] = await Promise.all([
    params,
    searchParams,
  ]);
  const locale = resolveLocaleCode(rawLocale);
  const strings = getDiscoveryStrings(locale);
  const data = withDiscoveryDatabase((db) =>
    loadCountryPageData(db, slug, {
      locale: rawLocale,
      page: parsePageQuery(query.page),
      pageSize: parsePageSizeQuery(query.pageSize),
    }),
  );
  if (data.status === 'not-found') notFound();

  const { country } = data;
  const basePath = `/${locale}/countries/${encodeURIComponent(country.slug)}`;

  return (
    <DiscoveryShell
      locale={data.locale}
      direction={data.direction}
      strings={strings}
      title={`${country.flagEmoji !== null ? `${country.flagEmoji} ` : ''}${country.name}`}
      subtitle={country.nativeName}
    >
      <p>
        <a href={`/${locale}/countries`}>{strings['country.back']}</a>
      </p>

      {data.culturalBackground !== null ? (
        <section aria-labelledby="country-cultural-background">
          <h2 id="country-cultural-background">
            {strings['recipe.culturalBackground']}
          </h2>
          <p>{data.culturalBackground}</p>
        </section>
      ) : null}

      <section aria-labelledby="country-regions-heading">
        <h2 id="country-regions-heading">
          {strings['country.regionsHeading']}
        </h2>
        {data.regions.length === 0 ? (
          <EmptyState locale={data.locale} messageKey="country.regionsEmpty" />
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
            {data.regions.map((region) => (
              <li key={region.id}>
                <a
                  href={`/${locale}/regions/${encodeURIComponent(region.slug)}`}
                  style={{
                    display: 'inline-block',
                    border: '1px solid #e4e4e7',
                    borderRadius: '999px',
                    paddingBlock: '0.25rem',
                    paddingInline: '0.75rem',
                    textDecoration: 'none',
                  }}
                >
                  {region.name}
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>

      {data.relatedCountries.length > 0 ? (
        <section aria-labelledby="country-related-heading">
          <h2 id="country-related-heading">
            {strings['country.relatedCountries']}
          </h2>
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
            {data.relatedCountries.map((other) => (
              <li key={other.id}>
                <a
                  href={`/${locale}/countries/${encodeURIComponent(other.slug)}`}
                >
                  {other.flagEmoji !== null ? (
                    <span aria-hidden="true">{other.flagEmoji} </span>
                  ) : null}
                  {other.name}
                </a>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section aria-labelledby="country-recipes-heading">
        <h2 id="country-recipes-heading">
          {strings['country.recipesHeading']}
        </h2>
        <p aria-live="polite">
          {formatDiscoveryMessage(strings['recipes.total'], {
            count: data.recipes.total,
          })}
        </p>
        {data.recipes.rows.length === 0 ? (
          <EmptyState locale={data.locale} messageKey="country.recipesEmpty" />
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
          hrefForPage={(page) => pageHref(basePath, page)}
          label={strings['country.recipesHeading']}
        />
      </section>
    </DiscoveryShell>
  );
}
