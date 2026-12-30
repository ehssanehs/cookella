/**
 * Root layout for every route: the single `<html>`/`<body>` pair for the app.
 *
 * `lang` and `dir` come from the active locale so Persian pages are
 * right-to-left at the document level (`fa` → `dir="rtl"`). A root layout
 * receives no route params, so `src/proxy.ts` resolves the locale from the
 * request path and passes it through an internal request header.
 */
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { headers } from 'next/headers';

import { getHtmlAttributes, isLocaleCode } from '../server/i18n/locale.ts';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: { default: 'Cookella', template: '%s · Cookella' },
  description:
    'Cookella — an international, bilingual cooking-education and food-discovery platform: recipes, step-by-step tutorials, personal cookbook and shopping lists.',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const store = await headers();
  const raw = store.get('x-cookella-locale');
  const { lang, dir } = getHtmlAttributes(isLocaleCode(raw) ? raw : undefined);

  return (
    <html lang={lang} dir={dir}>
      <body style={{ margin: 0, fontFamily: 'system-ui, -apple-system, sans-serif' }}>
        {children}
      </body>
    </html>
  );
}
