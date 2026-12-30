/**
 * `/[locale]/cook/[recipeSlug]` — interactive cooking-mode route.
 *
 * Server component: loads the published, localized recipe through
 * `loadCookingRecipe` and hands the plain data to the `CookingMode` client
 * surface. All session state, timers and persistence live in the client
 * component and the pure cooking domain services; this page issues no SQL of
 * its own. The only asset reference is the same-origin cooking stylesheet.
 */
import { notFound } from 'next/navigation';

import { CookingMode } from '../../../../components/cooking/CookingMode.tsx';
import { withDiscoveryDatabase } from '../../../../server/db/discovery-database.ts';
import { loadCookingRecipe } from '../../../../server/domain/cooking/recipe.ts';
import { getCookingStrings } from '../../../../server/domain/cooking/strings.ts';
import { resolveLocaleCode } from '../../../../server/i18n/locale.ts';

export const dynamic = 'force-dynamic';

interface CookPageProps {
  params: Promise<{ locale: string; recipeSlug: string }>;
}

/** Per-locale document title for the cooking mode route. */
export async function generateMetadata({ params }: CookPageProps) {
  const { locale: rawLocale, recipeSlug } = await params;
  const locale = resolveLocaleCode(rawLocale);
  const strings = getCookingStrings(locale);
  return {
    title: `${strings.documentTitle} — ${decodeURIComponent(recipeSlug)} — ${strings.brand}`,
    robots: { index: false, follow: true },
  };
}

export default async function CookPage({ params }: CookPageProps) {
  const { locale: rawLocale, recipeSlug } = await params;
  const locale = resolveLocaleCode(rawLocale);
  const recipe = withDiscoveryDatabase((db) =>
    loadCookingRecipe(db, decodeURIComponent(recipeSlug), locale),
  );
  if (recipe === null) notFound();

  return (
    <>
      <link rel="stylesheet" href="/styles/cooking-mode.css" />
      <CookingMode recipe={recipe} />
    </>
  );
}
