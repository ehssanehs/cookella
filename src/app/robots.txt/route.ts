/**
 * `/robots.txt` — crawl policy plus the absolute sitemap URL.
 *
 * Uses the SEO domain (`buildRobotsTxt`); the base URL comes from
 * `COOKELLA_SITE_URL` when set and from the request origin otherwise.
 */
import { buildRobotsTxt } from '../../server/domain/seo/robots.ts';

export const dynamic = 'force-dynamic';

function siteBaseUrl(request: Request): string {
  const configured = process.env.COOKELLA_SITE_URL;
  if (typeof configured === 'string' && configured.trim() !== '') {
    return configured.trim();
  }
  return new URL(request.url).origin;
}

export async function GET(request: Request): Promise<Response> {
  const body = buildRobotsTxt({ baseUrl: siteBaseUrl(request) });
  return new Response(body, {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}
