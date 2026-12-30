/**
 * Shared page shell for the country and region discovery routes.
 *
 * Sets `lang` and `dir` on the discovery region itself (so Persian content is
 * right-to-left even when a host layout has not set the root direction yet),
 * renders the discovery navigation with locale-prefixed links and wraps the
 * page content in a `<main>` landmark with a skip link for keyboard users.
 * Only CSS logical properties are used for spacing, so the layout mirrors in
 * RTL without overrides.
 */
import type { ReactNode } from 'react';

import type { DiscoveryStrings } from '../../server/domain/discovery/dictionary.ts';
import type { LocaleCode, TextDirection } from '../../server/i18n/locale.ts';

export interface DiscoveryShellProps {
  locale: LocaleCode;
  direction: TextDirection;
  strings: DiscoveryStrings;
  title: string;
  subtitle?: string | null;
  children: ReactNode;
}

export function DiscoveryShell({
  locale,
  direction,
  strings,
  title,
  subtitle,
  children,
}: DiscoveryShellProps) {
  const skipTarget = 'discovery-main';
  return (
    <div
      className="discovery-shell"
      lang={locale}
      dir={direction}
      style={{
        maxWidth: '72rem',
        marginInline: 'auto',
        paddingBlock: '1.5rem',
        paddingInline: '1rem',
        lineHeight: 1.6,
      }}
    >
      <a
        href={`#${skipTarget}`}
        style={{
          position: 'absolute',
          insetInlineStart: '-9999px',
          top: 0,
        }}
      >
        {title}
      </a>
      <header>
        <nav
          aria-label={strings['discovery.navigation']}
          style={{ display: 'flex', flexWrap: 'wrap', gap: '1rem', marginBlockEnd: '1rem' }}
        >
          <a href={`/${locale}/countries`}>{strings['discovery.countriesLink']}</a>
          <a href={`/${locale}/regions`}>{strings['discovery.regionsLink']}</a>
          <a href={`/${locale}/categories`}>{strings['discovery.categoriesLink']}</a>
          <a href={`/${locale}/search`}>{strings['discovery.searchLink']}</a>
        </nav>
        <h1 style={{ marginBlock: '0 0.25rem', fontSize: '2rem' }}>{title}</h1>
        {typeof subtitle === 'string' && subtitle !== '' ? (
          <p style={{ marginBlock: '0 1.5rem', maxWidth: '48rem' }}>{subtitle}</p>
        ) : null}
      </header>
      <main id={skipTarget}>{children}</main>
    </div>
  );
}

export default DiscoveryShell;
