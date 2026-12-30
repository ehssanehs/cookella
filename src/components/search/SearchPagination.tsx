/**
 * Pagination controls for `/[locale]/search`.
 *
 * Renders the pure `SearchPaginationModel` produced by
 * `buildSearchPagination`: previous/next links, the windowed page numbers
 * with ellipses, every href preserving the full filter state. Returns nothing
 * when there is at most one page. Uses logical spacing only (RTL-safe).
 */
import type { DiscoveryStrings } from '../../server/domain/discovery/dictionary.ts';
import type { SearchPaginationModel } from '../../server/domain/search/pagination.ts';

export interface SearchPaginationProps {
  pagination: SearchPaginationModel;
  strings: DiscoveryStrings;
}

const linkStyle = {
  paddingBlock: '0.25rem',
  paddingInline: '0.6rem',
  border: '1px solid #d4d4d8',
  borderRadius: '0.375rem',
  textDecoration: 'none',
} as const;

export function SearchPagination({ pagination, strings }: SearchPaginationProps) {
  if (pagination.totalPages <= 1) return null;
  return (
    <nav
      aria-label={strings['search.resultsHeading']}
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '0.5rem',
        marginBlock: '1.25rem',
      }}
    >
      {pagination.previousHref !== null ? (
        <a href={pagination.previousHref} rel="prev" style={linkStyle}>
          {strings['pagination.previous']}
        </a>
      ) : null}
      <ol
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '0.25rem',
          listStyle: 'none',
          margin: 0,
          padding: 0,
        }}
      >
        {pagination.items.map((item, index) =>
          item.type === 'ellipsis' ? (
            <li key={`ellipsis-${index}`} aria-hidden="true">
              <span>…</span>
            </li>
          ) : (
            <li key={`page-${item.page}`}>
              <a
                href={item.href}
                aria-current={item.current ? 'page' : undefined}
                style={{
                  ...linkStyle,
                  fontWeight: item.current ? 700 : 400,
                }}
              >
                {item.label}
              </a>
            </li>
          ),
        )}
      </ol>
      {pagination.nextHref !== null ? (
        <a href={pagination.nextHref} rel="next" style={linkStyle}>
          {strings['pagination.next']}
        </a>
      ) : null}
    </nav>
  );
}

export default SearchPagination;
