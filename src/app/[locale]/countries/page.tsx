/**
 * `/[locale]/countries` — country discovery index.
 *
 * Thin App Router page: loads data through the discovery service
 * (`loadCountriesPageData`), which composes the taxonomy repository. This file
 * contains no persistence logic and issues no queries directly.
 */
import { EmptyState } from '../../../components/discovery/EmptyState.tsx';
import { DiscoveryShell } from '../../../components/discovery/DiscoveryShell.tsx';
import { Pagination } from '../../../components/discovery/Pagination.tsx';
import { withDiscoveryDatabase } from '../../../server/db/discovery-database.ts';
import {
  loadCountriesPageData,
  pageHref,
  parsePageQuery,
  parsePageSizeQuery,
} from '../../../server/domain/discovery/country-region-pages.ts';
import {
  formatDiscoveryMessage,
  getDiscoveryStrings,
} from '../../../server/domain/discovery/dictionary.ts';
import { resolveLocaleCode } from '../../../server/i18n/locale.ts';

export const dynamic = 'force-dynamic';

interface CountriesPageProps {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function CountriesPage({
  params,
  searchParams,
}: CountriesPageProps) {
  const [{ locale: rawLocale }, query] = await Promise.all([
    params,
    searchParams,
  ]);
  const locale = resolveLocaleCode(rawLocale);
  const strings = getDiscoveryStrings(locale);
  const data = withDiscoveryDatabase((db) =>
    loadCountriesPageData(db, {
      locale: rawLocale,
      page: parsePageQuery(query.page),
      pageSize: parsePageSizeQuery(query.pageSize),
    }),
  );

  const basePath = `/${locale}/countries`;
  const countryList = data.countries;

  return (
    <DiscoveryShell
      locale={data.locale}
      direction={data.direction}
      strings={strings}
      title={strings['countries.title']}
      subtitle={strings['countries.subtitle']}
    >
      <p aria-live="polite">
        {formatDiscoveryMessage(strings['countries.total'], {
          count: data.totalCountries,
        })}
      </p>

      {countryList.rows.length === 0 ? (
        <EmptyState locale={data.locale} messageKey="countries.empty" />
      ) : (
        <ul
          style={{
            listStyle: 'none',
            margin: 0,
            padding: 0,
            display: 'grid',
            gap: '1rem',
            gridTemplateColumns: 'repeat(auto-fill, minmax(15rem, 1fr))',
          }}
        >
          {countryList.rows.map((country) => (
            <li key={country.id}>
              <article
                style={{
                  border: '1px solid #e4e4e7',
                  borderRadius: '0.75rem',
                  paddingBlock: '1rem',
                  paddingInline: '1rem',
                  height: '100%',
                }}
              >
                <h2 style={{ marginBlock: '0 0.25rem', fontSize: '1.2rem' }}>
                  <a href={`${basePath}/${encodeURIComponent(country.slug)}`}>
                    {country.flagEmoji !== null ? (
                      <span aria-hidden="true">{country.flagEmoji} </span>
                    ) : null}
                    {country.name}
                  </a>
                </h2>
                {country.nativeName !== null &&
                country.nativeName !== country.name ? (
                  <p style={{ marginBlock: '0 0.5rem', fontSize: '0.85rem' }}>
                    {country.nativeName}
                  </p>
                ) : null}
                {country.description !== null ? (
                  <p style={{ marginBlock: '0 0.5rem' }}>
                    {country.description}
                  </p>
                ) : null}
                <p style={{ marginBlock: 0, fontSize: '0.85rem' }}>
                  <span>
                    {formatDiscoveryMessage(strings['countries.recipeCount'], {
                      count: country.recipeCount,
                    })}
                  </span>
                  {' · '}
                  <span>
                    {formatDiscoveryMessage(strings['countries.regionCount'], {
                      count: country.regions.length,
                    })}
                  </span>
                </p>
                {country.regions.length > 0 ? (
                  <ul
                    aria-label={strings['country.regionsHeading']}
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '0.4rem',
                      listStyle: 'none',
                      marginBlock: '0.5rem 0',
                      marginInline: 0,
                      padding: 0,
                      fontSize: '0.85rem',
                    }}
                  >
                    {country.regions.map((region) => (
                      <li key={region.id}>
                        <a
                          href={`/${locale}/regions/${encodeURIComponent(region.slug)}`}
                        >
                          {region.name}
                        </a>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <p style={{ marginBlock: '0.5rem 0', fontSize: '0.9rem' }}>
                  <a
                    href={`${basePath}/${encodeURIComponent(country.slug)}`}
                    aria-label={`${strings['countries.view']}: ${country.name}`}
                  >
                    {strings['countries.view']}
                  </a>
                </p>
              </article>
            </li>
          ))}
        </ul>
      )}

      <Pagination
        strings={strings}
        page={countryList.page}
        totalPages={countryList.totalPages}
        hrefForPage={(page) => pageHref(basePath, page)}
        label={strings['countries.title']}
      />
    </DiscoveryShell>
  );
}
