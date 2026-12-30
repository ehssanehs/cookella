/**
 * Shared shell for the account pages (`/[locale]/login`, `/register`,
 * `/forgot-password`).
 *
 * Sets `lang` and `dir` on the account region so the Persian surface renders
 * right-to-left regardless of the host layout, and renders localized
 * navigation plus a language switch that keeps the user on the same page.
 * Uses CSS logical properties only so spacing mirrors in RTL.
 */
import type { ReactNode } from 'react';

import type { LocaleCode, TextDirection } from '../../server/i18n/locale.ts';
import type { AuthStrings } from '../../server/domain/auth/strings.ts';

export interface AuthShellProps {
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  readonly strings: AuthStrings;
  /** Locale-relative path of the current page, e.g. `/login`. */
  readonly pagePath: string;
  readonly title: string;
  readonly subtitle?: string | null;
  readonly children: ReactNode;
}

export function AuthShell({
  locale,
  direction,
  strings,
  pagePath,
  title,
  subtitle,
  children,
}: AuthShellProps) {
  const skipTarget = 'account-main';
  const otherLocale: LocaleCode = locale === 'fa' ? 'en' : 'fa';
  const normalizedPath = pagePath.startsWith('/') ? pagePath : `/${pagePath}`;

  return (
    <div
      className="auth-shell"
      lang={locale}
      dir={direction}
      style={{
        maxWidth: '32rem',
        marginInline: 'auto',
        paddingBlock: '2rem',
        paddingInline: '1rem',
        lineHeight: 1.6,
      }}
    >
      <a
        href={`#${skipTarget}`}
        style={{ position: 'absolute', insetInlineStart: '-9999px', top: 0 }}
      >
        {strings['auth.skipLink']}
      </a>
      <header>
        <nav
          aria-label={strings['auth.navigation.primary']}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: '0.75rem',
            marginBlockEnd: '1rem',
            fontSize: '0.9rem',
          }}
        >
          <a href={`/${locale}`}>{strings['auth.navigation.home']}</a>
          <a href={`/${locale}/login`}>{strings['auth.navigation.login']}</a>
          <a href={`/${locale}/register`}>{strings['auth.navigation.register']}</a>
          <span style={{ marginInlineStart: 'auto' }}>
            <a
              href={`/${otherLocale}${normalizedPath}`}
              hrefLang={otherLocale}
              lang={otherLocale}
            >
              {otherLocale === 'fa'
                ? strings['auth.fields.languageFa']
                : strings['auth.fields.languageEn']}
            </a>
          </span>
        </nav>
        <p style={{ marginBlock: '0 0.25rem', fontWeight: 700 }}>{strings['auth.brand']}</p>
        <h1 style={{ marginBlock: '0 0.25rem', fontSize: '1.75rem' }}>{title}</h1>
        {typeof subtitle === 'string' && subtitle !== '' ? (
          <p style={{ marginBlock: '0 1.5rem' }}>{subtitle}</p>
        ) : null}
      </header>
      <main id={skipTarget}>{children}</main>
      <footer style={{ marginBlockStart: '2rem', fontSize: '0.8rem' }}>
        <p>{strings['auth.footer']}</p>
      </footer>
    </div>
  );
}

export default AuthShell;
