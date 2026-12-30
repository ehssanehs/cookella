/**
 * `/[locale]/register` — account registration surface.
 *
 * Thin App Router server component: resolves the locale, reads the localized
 * dictionary and renders the shared account shell around the client form.
 * Account creation is performed by the local `/api/auth/register` handler.
 */
import { AuthForm } from '../../../components/auth/AuthForm.tsx';
import { AuthShell } from '../../../components/auth/AuthShell.tsx';
import { getAuthStrings } from '../../../server/domain/auth/strings.ts';
import { getHtmlAttributes, resolveLocaleCode } from '../../../server/i18n/locale.ts';

export const dynamic = 'force-dynamic';

interface RegisterPageProps {
  params: Promise<{ locale: string }>;
}

export default async function RegisterPage({ params }: RegisterPageProps) {
  const { locale: rawLocale } = await params;
  const locale = resolveLocaleCode(rawLocale);
  const strings = getAuthStrings(locale);
  const { dir: direction } = getHtmlAttributes(locale);

  return (
    <AuthShell
      locale={locale}
      direction={direction}
      strings={strings}
      pagePath="/register"
      title={strings['auth.register.title']}
      subtitle={strings['auth.register.subtitle']}
    >
      <AuthForm mode="register" locale={locale} strings={strings} />
    </AuthShell>
  );
}
