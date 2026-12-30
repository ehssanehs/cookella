/**
 * `/sitemap.xml` — XML sitemap for every public route in both locales.
 *
 * Reads only published recipe slugs and the active taxonomy slugs, then hands
 * them to the SEO domain (`buildSitemapXml`), which emits locale-prefixed
 * URLs with hreflang alternates. The base URL is `COOKELLA_SITE_URL` when set
 * and the request origin otherwise, so a deployment never advertises the
 * placeholder domain.
 */
import { withDiscoveryDatabase } from '../../server/db/discovery-database.ts';
import { buildSitemapXml } from '../../server/domain/seo/sitemap.ts';

export const dynamic = 'force-dynamic';

interface SlugRow {
  slug: string;
  lastmod: string | null;
}

function siteBaseUrl(request: Request): string {
  const configured = process.env.COOKELLA_SITE_URL;
  if (typeof configured === 'string' && configured.trim() !== '') {
    return configured.trim();
  }
  return new URL(request.url).origin;
}

export async function GET(request: Request): Promise<Response> {
  const content = withDiscoveryDatabase((db) => ({
    recipes: db
      .prepare(
        `SELECT slug, updated_at AS lastmod FROM recipes
          WHERE status = 'published' AND deleted_at IS NULL
          ORDER BY slug`,
      )
      .all() as unknown as SlugRow[],
    countries: db
      .prepare(
        `SELECT slug, updated_at AS lastmod FROM countries
          WHERE is_active = 1 ORDER BY slug`,
      )
      .all() as unknown as SlugRow[],
    categories: db
      .prepare(
        `SELECT slug, updated_at AS lastmod FROM categories
          WHERE is_active = 1 ORDER BY slug`,
      )
      .all() as unknown as SlugRow[],
    regions: db
      .prepare(
        `SELECT slug, updated_at AS lastmod FROM regions ORDER BY slug`,
      )
      .all() as unknown as SlugRow[],
  }));

  const xml = buildSitemapXml(content, { baseUrl: siteBaseUrl(request) });
  return new Response(xml, {
    headers: { 'content-type': 'application/xml; charset=utf-8' },
  });
}
