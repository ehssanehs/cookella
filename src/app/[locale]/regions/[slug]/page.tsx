/**
 * `/[locale]/regions/[slug]` — localized region page with cultural
 * background, its country and related regions, and a paginated recipe list.
 *
 * Thin App Router page: loads data through the discovery service
 * (`loadRegionPageData`). Unknown or inactive slugs produce a not-found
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
  loadRegionPageData,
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

interface RegionPageProps {
  params: Promise<{ locale: string; slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function RegionPage({
  params,
  searchParams,
}: RegionPageProps) {
  const [{ locale: rawLocale, slug }, query] = await Promise.all([
    params,
    searchParams,
  ]);
  const locale = resolveLocaleCode(rawLocale);
  const strings = getDiscoveryStrings(locale);
  const data = withDiscoveryDatabase((db) =>
    loadRegionPageData(db, slug, {
      locale: rawLocale,
      page: parsePageQuery(query.page),
      pageSize: parsePageSizeQuery(query.pageSize),
      countrySlug:
        typeof query.country === 'string' ? query.country : undefined,
    }),
  );
  if (data.status === 'not-found') notFound();

  const { region, country } = data;
  const basePath = `/${locale}/regions/${encodeURIComponent(region.slug)}`;

  return (
    <DiscoveryShell
      locale={data.locale}
      direction={data.direction}
      strings={strings}
      title={region.name}
      subtitle={region.description}
    >
      <p>
        <a href={`/${locale}/regions`}>{strings['region.back']}</a>
      </p>

      <p>
        {strings['region.countryLabel']}:{' '}
        <a href={`/${locale}/countries/${encodeURIComponent(country.slug)}`}>
          {country.flagEmoji !== null ? (
            <span aria-hidden="true">{country.flagEmoji} </span>
          ) : null}
          {country.name}
        </a>
      </p>

      {data.culturalBackground !== null ? (
        <section aria-labelledby="region-cultural-background">
          <h2 id="region-cultural-background">
            {strings['recipe.culturalBackground']}
          </h2>
          <p>{data.culturalBackground}</p>
        </section>
      ) : null}

      <section aria-labelledby="region-related-heading">
        <h2 id="region-related-heading">
          {strings['region.relatedHeading']}
        </h2>
        {data.relatedRegions.length === 0 ? (
          <EmptyState locale={data.locale} messageKey="region.relatedEmpty" />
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
            {data.relatedRegions.map((related) => (
              <li key={related.id}>
                <a
                  href={`/${locale}/regions/${encodeURIComponent(related.slug)}`}
                  style={{
                    display: 'inline-block',
                    border: '1px solid #e4e4e7',
                    borderRadius: '999px',
                    paddingBlock: '0.25rem',
                    paddingInline: '0.75rem',
                    textDecoration: 'none',
                  }}
                >
                  {related.name}
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>

      {data.relatedCountries.length > 0 ? (
        <section aria-labelledby="region-related-countries-heading">
          <h2 id="region-related-countries-heading">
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

      <section aria-labelledby="region-recipes-heading">
        <h2 id="region-recipes-heading">
          {strings['region.recipesHeading']}
        </h2>
        <p aria-live="polite">
          {formatDiscoveryMessage(strings['recipes.total'], {
            count: data.recipes.total,
          })}
        </p>
        {data.recipes.rows.length === 0 ? (
          <EmptyState locale={data.locale} messageKey="region.recipesEmpty" />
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
          label={strings['region.recipesHeading']}
        />
      </section>
    </DiscoveryShell>
  );
}
