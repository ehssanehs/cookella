/**
 * `/[locale]/regions` — region discovery index.
 *
 * Thin App Router page: loads data through the discovery service
 * (`loadRegionsPageData`). This file issues no queries directly.
 */
import { EmptyState } from '../../../components/discovery/EmptyState.tsx';
import { DiscoveryShell } from '../../../components/discovery/DiscoveryShell.tsx';
import { Pagination } from '../../../components/discovery/Pagination.tsx';
import { withDiscoveryDatabase } from '../../../server/db/discovery-database.ts';
import {
  loadRegionsPageData,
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

interface RegionsPageProps {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function RegionsPage({
  params,
  searchParams,
}: RegionsPageProps) {
  const [{ locale: rawLocale }, query] = await Promise.all([
    params,
    searchParams,
  ]);
  const locale = resolveLocaleCode(rawLocale);
  const strings = getDiscoveryStrings(locale);
  const data = withDiscoveryDatabase((db) =>
    loadRegionsPageData(db, {
      locale: rawLocale,
      page: parsePageQuery(query.page),
      pageSize: parsePageSizeQuery(query.pageSize),
    }),
  );

  const basePath = `/${locale}/regions`;
  const regionList = data.regions;

  return (
    <DiscoveryShell
      locale={data.locale}
      direction={data.direction}
      strings={strings}
      title={strings['regions.title']}
      subtitle={strings['regions.subtitle']}
    >
      <p aria-live="polite">
        {formatDiscoveryMessage(strings['regions.total'], {
          count: data.totalRegions,
        })}
      </p>

      {regionList.rows.length === 0 ? (
        <EmptyState locale={data.locale} messageKey="regions.empty" />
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
          {regionList.rows.map((region) => (
            <li key={region.id}>
              <article
                style={{
                  border: '1px solid #e4e4e7',
                  borderRadius: '0.75rem',
                  paddingBlock: '1rem',
                  paddingInline: '1rem',
                  height: '100%',
                }}
              >
                <h2 style={{ marginBlock: '0 0.25rem', fontSize: '1.15rem' }}>
                  <a
                    href={`${basePath}/${encodeURIComponent(region.slug)}`}
                  >
                    {region.name}
                  </a>
                </h2>
                <p style={{ marginBlock: '0 0.5rem', fontSize: '0.875rem' }}>
                  {strings['regions.countryLabel']}:{' '}
                  <a
                    href={`/${locale}/countries/${encodeURIComponent(region.country.slug)}`}
                  >
                    {region.country.flagEmoji !== null ? (
                      <span aria-hidden="true">{region.country.flagEmoji} </span>
                    ) : null}
                    {region.country.name}
                  </a>
                </p>
                {region.description !== null ? (
                  <p style={{ marginBlock: '0 0.5rem' }}>
                    {region.description}
                  </p>
                ) : null}
                <p style={{ marginBlock: 0, fontSize: '0.85rem' }}>
                  {formatDiscoveryMessage(strings['regions.recipeCount'], {
                    count: region.recipeCount,
                  })}
                </p>
                <p style={{ marginBlock: '0.5rem 0', fontSize: '0.9rem' }}>
                  <a
                    href={`${basePath}/${encodeURIComponent(region.slug)}`}
                    aria-label={`${strings['regions.view']}: ${region.name}`}
                  >
                    {strings['regions.view']}
                  </a>
                </p>
              </article>
            </li>
          ))}
        </ul>
      )}

      <Pagination
        strings={strings}
        page={regionList.page}
        totalPages={regionList.totalPages}
        hrefForPage={(page) => pageHref(basePath, page)}
        label={strings['regions.title']}
      />
    </DiscoveryShell>
  );
}
