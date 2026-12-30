/**
 * Locale-aware pagination controls for discovery recipe and taxonomy lists.
 *
 * Renders a `<nav aria-label>` with previous/next links, numbered page links
 * and a localized "Page X of Y" summary. Hrefs are built by the caller so the
 * same component works for `/countries`, `/regions` and the detail pages'
 * `?page=` query strings. All text comes from the discovery dictionary.
 */
import type { DiscoveryStrings } from '../../server/domain/discovery/dictionary.ts';
import { formatDiscoveryMessage } from '../../server/domain/discovery/dictionary.ts';

export interface PaginationProps {
  strings: DiscoveryStrings;
  page: number;
  totalPages: number;
  /** Builds the href for a 1-based page number. */
  hrefForPage: (page: number) => string;
  /** Optional accessible label for the navigation landmark. */
  label?: string;
}

const linkStyle = {
  paddingBlock: '0.25rem',
  paddingInline: '0.6rem',
  border: '1px solid #d4d4d8',
  borderRadius: '0.375rem',
  textDecoration: 'none',
} as const;

export function Pagination({
  strings,
  page,
  totalPages,
  hrefForPage,
  label,
}: PaginationProps) {
  if (!Number.isFinite(totalPages) || totalPages <= 1) return null;
  const current = Math.min(Math.max(1, Math.floor(page)), totalPages);
  const pages: number[] = [];
  for (let candidate = 1; candidate <= totalPages; candidate += 1) {
    pages.push(candidate);
  }
  return (
    <nav
      aria-label={label ?? strings['discovery.navigation']}
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '0.5rem',
        marginBlock: '1.25rem',
      }}
    >
      {current > 1 ? (
        <a href={hrefForPage(current - 1)} rel="prev" style={linkStyle}>
          {strings['pagination.previous']}
        </a>
      ) : null}
      <ol
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '0.25rem',
          listStyle: 'none',
          margin: 0,
          padding: 0,
        }}
      >
        {pages.map((candidate) => (
          <li key={candidate}>
            <a
              href={hrefForPage(candidate)}
              aria-current={candidate === current ? 'page' : undefined}
              style={{
                ...linkStyle,
                fontWeight: candidate === current ? 700 : 400,
              }}
            >
              {candidate}
            </a>
          </li>
        ))}
      </ol>
      {current < totalPages ? (
        <a href={hrefForPage(current + 1)} rel="next" style={linkStyle}>
          {strings['pagination.next']}
        </a>
      ) : null}
      <span aria-live="polite" style={{ marginInlineStart: '0.25rem' }}>
        {formatDiscoveryMessage(strings['pagination.pageOf'], {
          page: current,
          pages: totalPages,
        })}
      </span>
    </nav>
  );
}

export default Pagination;
