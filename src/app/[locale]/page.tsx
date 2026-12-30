/**
 * `/[locale]` — the localized homepage.
 *
 * Renders the admin-configured homepage modules (hero, featured cuisines,
 * trending, new, seasonal, collections, search prompt) from the assembly
 * domain (`assembleHomepage`), which already resolves localized names and the
 * module order. Links point at the discovery, category and recipe routes that
 * exist in this app; collections and custom cards render as static entries
 * until a collection page exists.
 *
 * Thin App Router page: no SQL here, only the shared discovery database
 * wrapper and the homepage service.
 */
import { DiscoveryShell } from '../../components/discovery/DiscoveryShell.tsx';
import { withDiscoveryDatabase } from '../../server/db/discovery-database.ts';
import { getDiscoveryStrings } from '../../server/domain/discovery/dictionary.ts';
import {
  assembleHomepage,
  type HomepageItem,
} from '../../server/domain/homepage/assembly.ts';
import { resolveLocaleCode } from '../../server/i18n/locale.ts';

export const dynamic = 'force-dynamic';

interface HomePageProps {
  params: Promise<{ locale: string }>;
}

function itemHref(locale: string, item: HomepageItem): string | null {
  switch (item.type) {
    case 'recipe':
      return `/${locale}/recipes/${item.slug}`;
    case 'country':
      return `/${locale}/countries/${item.slug}`;
    case 'category':
      return `/${locale}/categories/${item.slug}`;
    default:
      return null;
  }
}

function itemSummary(item: HomepageItem): string {
  switch (item.type) {
    case 'recipe':
      return `${item.totalMinutes} min · ${item.difficulty}`;
    case 'country':
      return item.description;
    case 'category':
      return item.description;
    default:
      return item.description ?? '';
  }
}

export default async function HomePage({ params }: HomePageProps) {
  const { locale: rawLocale } = await params;
  const locale = resolveLocaleCode(rawLocale);
  const strings = getDiscoveryStrings(locale);
  const home = withDiscoveryDatabase((db) => assembleHomepage(db, { locale: rawLocale }));

  return (
    <DiscoveryShell
      locale={home.locale}
      direction={home.direction}
      strings={strings}
      title={home.siteName}
    >
      {home.modules.length === 0 ? (
        <p>{strings['search.empty']}</p>
      ) : (
        home.modules.map((module) => (
          <section
            key={module.key}
            aria-labelledby={`home-module-${module.key}`}
            style={{ marginBlockEnd: '2rem' }}
          >
            <h2 id={`home-module-${module.key}`} style={{ marginBlockEnd: '0.25rem' }}>
              {module.title || module.kind}
            </h2>
            {module.subtitle ? <p style={{ marginBlockStart: 0 }}>{module.subtitle}</p> : null}
            {module.items.length === 0 ? (
              <p>{strings['search.empty']}</p>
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
                {module.items.map((item) => {
                  const href = itemHref(locale, item);
                  const summary = itemSummary(item);
                  return (
                    <li
                      key={`${item.type}-${item.id}`}
                      style={{
                        border: '1px solid #d8d8d8',
                        borderRadius: '0.5rem',
                        padding: '0.75rem 1rem',
                      }}
                    >
                      {href ? (
                        <a href={href} style={{ fontWeight: 600 }}>
                          {item.name}
                        </a>
                      ) : (
                        <span style={{ fontWeight: 600 }}>{item.name}</span>
                      )}
                      {summary ? (
                        <p style={{ margin: '0.35rem 0 0' }}>{summary}</p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        ))
      )}
    </DiscoveryShell>
  );
}
