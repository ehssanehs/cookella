/**
 * Root route (`/`): negotiates a locale from the stored preference cookie and
 * the request's `Accept-Language` header, then redirects to the localized
 * root (`/en` or `/fa`).
 *
 * This module deliberately reads nothing from the database or any repository:
 * it only touches request headers through `next/headers` and the pure
 * decision helpers in `server/i18n/negotiation.ts`.
 */
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import {
  LOCALE_COOKIE_NAME,
  buildLocaleRedirectTarget,
  decideLocale,
} from '../server/i18n/negotiation.ts';

export const dynamic = 'force-dynamic';

export default async function RootPage(): Promise<never> {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);

  const locale = decideLocale({
    cookieLocale: cookieStore.get(LOCALE_COOKIE_NAME)?.value,
    acceptLanguage: headerStore.get('accept-language'),
  });

  redirect(buildLocaleRedirectTarget(locale));
}
