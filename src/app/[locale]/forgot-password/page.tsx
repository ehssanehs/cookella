/**
 * `/[locale]/forgot-password` — password recovery request surface.
 *
 * Thin App Router server component: resolves the locale, reads the localized
 * dictionary and renders the shared account shell around the client form. The
 * recovery request is handled by `/api/auth/recovery`, which always returns
 * the same accepted message so account existence is never disclosed.
 */
import { AuthForm } from '../../../components/auth/AuthForm.tsx';
import { AuthShell } from '../../../components/auth/AuthShell.tsx';
import { getAuthStrings } from '../../../server/domain/auth/strings.ts';
import { getHtmlAttributes, resolveLocaleCode } from '../../../server/i18n/locale.ts';

export const dynamic = 'force-dynamic';

interface ForgotPasswordPageProps {
  params: Promise<{ locale: string }>;
}

export default async function ForgotPasswordPage({ params }: ForgotPasswordPageProps) {
  const { locale: rawLocale } = await params;
  const locale = resolveLocaleCode(rawLocale);
  const strings = getAuthStrings(locale);
  const { dir: direction } = getHtmlAttributes(locale);

  return (
    <AuthShell
      locale={locale}
      direction={direction}
      strings={strings}
      pagePath="/forgot-password"
      title={strings['auth.recovery.title']}
      subtitle={strings['auth.recovery.subtitle']}
    >
      <AuthForm mode="recovery" locale={locale} strings={strings} />
    </AuthShell>
  );
}
