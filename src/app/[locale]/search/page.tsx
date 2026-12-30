/**
 * `/[locale]/search` — shareable advanced recipe search.
 *
 * Thin App Router server component: the URL query string is parsed with
 * `parseQueryToFilters` and the page renders the payload from
 * `loadSearchPageData` (filter panel, result count, recipe cards, pagination
 * and localized empty state). It never issues SQL or imports repositories.
 *
 * Switching language links to the same query string under the other locale
 * prefix, so a shared search URL works unchanged in `en` and `fa`. Every
 * string comes from the bilingual dictionary; spacing is logical so the page
 * mirrors correctly in RTL.
 */
import { EmptyState } from '../../../components/discovery/EmptyState.tsx';
import { DiscoveryShell } from '../../../components/discovery/DiscoveryShell.tsx';
import { RecipeCard } from '../../../components/discovery/RecipeCard.tsx';
import { FilterPanel } from '../../../components/search/FilterPanel.tsx';
import { SearchPagination } from '../../../components/search/SearchPagination.tsx';
import { withDiscoveryDatabase } from '../../../server/db/discovery-database.ts';
import {
  formatDiscoveryMessage,
  getDiscoveryStrings,
} from '../../../server/domain/discovery/dictionary.ts';
import { loadSearchPageData } from '../../../server/domain/search/search-page.ts';
import { parseQueryToFilters } from '../../../server/domain/search/query-state.ts';
import { resolveLocaleCode } from '../../../server/i18n/locale.ts';

export const dynamic = 'force-dynamic';

interface SearchPageProps {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function SearchPage({
  params,
  searchParams,
}: SearchPageProps) {
  const [{ locale: rawLocale }, query] = await Promise.all([
    params,
    searchParams,
  ]);
  const locale = resolveLocaleCode(rawLocale);
  const strings = getDiscoveryStrings(locale);
  const filters = parseQueryToFilters(query);
  const data = withDiscoveryDatabase((db) =>
    loadSearchPageData(db, { locale, filters }),
  );

  return (
    <DiscoveryShell
      locale={data.locale}
      direction={data.direction}
      strings={strings}
      title={strings['search.title']}
      subtitle={strings['search.subtitle']}
    >
      <nav
        aria-label={strings['search.localeSwitch']}
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '0.5rem',
          marginBlockEnd: '1rem',
        }}
      >
        <span>{strings['search.localeSwitch']}:</span>
        <a
          href={data.localeLinks.en}
          hrefLang="en"
          lang="en"
          aria-current={data.locale === 'en' ? 'true' : undefined}
          style={{ fontWeight: data.locale === 'en' ? 700 : 400 }}
        >
          English
        </a>
        <a
          href={data.localeLinks.fa}
          hrefLang="fa"
          lang="fa"
          aria-current={data.locale === 'fa' ? 'true' : undefined}
          style={{ fontWeight: data.locale === 'fa' ? 700 : 400 }}
        >
          فارسی
        </a>
      </nav>

      <FilterPanel data={data} strings={strings} />

      <section aria-labelledby="search-results-heading">
        <h2 id="search-results-heading" style={{ fontSize: '1.15rem' }}>
          {strings['search.resultsHeading']}
        </h2>

        <nav
          aria-label={strings['search.sortLabel']}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: '0.5rem',
            marginBlockEnd: '0.75rem',
          }}
        >
          <span>{strings['search.sortLabel']}:</span>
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

        <p aria-live="polite" data-result-count={data.totalCount.total}>
          {data.totalCount.text}
          {data.totalCount.rangeText !== ''
            ? ` — ${data.totalCount.rangeText}`
            : ''}
          {data.hasActiveFilters
            ? ` (${formatDiscoveryMessage(strings['search.activeFilters'], {
                count: data.activeFilterCount,
              })})`
            : ''}
        </p>

        {data.emptyState !== null ? (
          <EmptyState
            locale={data.locale}
            messageKey={data.emptyState.messageKey}
          />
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
            {data.results.rows.map((recipe) => (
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

        <SearchPagination pagination={data.pagination} strings={strings} />
      </section>
    </DiscoveryShell>
  );
}
