/**
 * `/[locale]/login` — account login surface.
 *
 * Thin App Router server component: resolves the locale, reads the localized
 * dictionary and renders the shared account shell around the client form.
 * Authentication is performed by the local `/api/auth/login` handler.
 */
import { AuthForm } from '../../../components/auth/AuthForm.tsx';
import { AuthShell } from '../../../components/auth/AuthShell.tsx';
import { getAuthStrings } from '../../../server/domain/auth/strings.ts';
import { getHtmlAttributes, resolveLocaleCode } from '../../../server/i18n/locale.ts';

export const dynamic = 'force-dynamic';

interface LoginPageProps {
  params: Promise<{ locale: string }>;
}

export default async function LoginPage({ params }: LoginPageProps) {
  const { locale: rawLocale } = await params;
  const locale = resolveLocaleCode(rawLocale);
  const strings = getAuthStrings(locale);
  const { dir: direction } = getHtmlAttributes(locale);

  return (
    <AuthShell
      locale={locale}
      direction={direction}
      strings={strings}
      pagePath="/login"
      title={strings['auth.login.title']}
      subtitle={strings['auth.login.subtitle']}
    >
      <AuthForm mode="login" locale={locale} strings={strings} />
    </AuthShell>
  );
}
