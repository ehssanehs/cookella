/**
 * Next.js 16 Proxy (the middleware entry point): resolves the locale from the
 * request path (`/fa/...` → `fa`, everything else → `en`) and stamps it onto an
 * internal request header so the root layout can render `<html lang dir>`.
 *
 * Static assets and API routes are excluded by the matcher: they do not render
 * the document and must not pay for the header hop.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { localeFromPathname } from './server/i18n/locale.ts';

export function proxy(request: NextRequest) {
  const locale = localeFromPathname(request.nextUrl.pathname) ?? 'en';
  const headers = new Headers(request.headers);
  headers.set('x-cookella-locale', locale);
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: [
    '/((?!api|_next/static|_next/image|icons|favicon.ico|sw.js|offline.html|manifest|scripts|styles).*)',
  ],
};
