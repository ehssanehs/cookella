/**
 * `/[locale]/categories` — food category discovery index.
 *
 * Thin App Router page: loads data through the discovery service
 * (`loadCategoriesPageData`), which composes the taxonomy repository. This
 * file contains no persistence logic and issues no queries directly.
 */
import { EmptyState } from '../../../components/discovery/EmptyState.tsx';
import { DiscoveryShell } from '../../../components/discovery/DiscoveryShell.tsx';
import { Pagination } from '../../../components/discovery/Pagination.tsx';
import { withDiscoveryDatabase } from '../../../server/db/discovery-database.ts';
import {
  buildCategoriesIndexHref,
  loadCategoriesPageData,
  parsePageQuery,
  parsePageSizeQuery,
} from '../../../server/domain/discovery/category-pages.ts';
import {
  formatDiscoveryMessage,
  getDiscoveryStrings,
} from '../../../server/domain/discovery/dictionary.ts';
import { resolveLocaleCode } from '../../../server/i18n/locale.ts';

export const dynamic = 'force-dynamic';

interface CategoriesPageProps {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function CategoriesPage({
  params,
  searchParams,
}: CategoriesPageProps) {
  const [{ locale: rawLocale }, query] = await Promise.all([
    params,
    searchParams,
  ]);
  const locale = resolveLocaleCode(rawLocale);
  const strings = getDiscoveryStrings(locale);
  const data = withDiscoveryDatabase((db) =>
    loadCategoriesPageData(db, {
      locale: rawLocale,
      page: parsePageQuery(query.page),
      pageSize: parsePageSizeQuery(query.pageSize),
    }),
  );

  const basePath = `/${locale}/categories`;
  const categoryList = data.categories;

  return (
    <DiscoveryShell
      locale={data.locale}
      direction={data.direction}
      strings={strings}
      title={strings['categories.title']}
      subtitle={strings['categories.subtitle']}
    >
      <p aria-live="polite">
        {formatDiscoveryMessage(strings['categories.total'], {
          count: data.totalCategories,
        })}
        {' · '}
        {formatDiscoveryMessage(strings['recipes.total'], {
          count: data.totalRecipes,
        })}
      </p>

      {categoryList.rows.length === 0 ? (
        <EmptyState locale={data.locale} messageKey="categories.empty" />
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
          {categoryList.rows.map((category) => (
            <li key={category.id}>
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
                  <a href={`${basePath}/${encodeURIComponent(category.slug)}`}>
                    {category.name}
                  </a>
                </h2>
                {category.description !== null ? (
                  <p style={{ marginBlock: '0 0.5rem' }}>
                    {category.description}
                  </p>
                ) : null}
                <p style={{ marginBlock: 0, fontSize: '0.85rem' }}>
                  <span>
                    {formatDiscoveryMessage(strings['categories.recipeCount'], {
                      count: category.recipeCount,
                    })}
                  </span>
                  {category.childCount > 0 ? (
                    <>
                      {' · '}
                      <span>
                        {formatDiscoveryMessage(
                          strings['categories.subcategoryCount'],
                          { count: category.childCount },
                        )}
                      </span>
                    </>
                  ) : null}
                </p>
                <p style={{ marginBlock: '0.5rem 0', fontSize: '0.9rem' }}>
                  <a
                    href={`${basePath}/${encodeURIComponent(category.slug)}`}
                    aria-label={`${strings['categories.view']}: ${category.name}`}
                  >
                    {strings['categories.view']}
                  </a>
                </p>
              </article>
            </li>
          ))}
        </ul>
      )}

      <Pagination
        strings={strings}
        page={categoryList.page}
        totalPages={categoryList.totalPages}
        hrefForPage={(page) => buildCategoriesIndexHref(locale, page)}
        label={strings['categories.title']}
      />
    </DiscoveryShell>
  );
}
