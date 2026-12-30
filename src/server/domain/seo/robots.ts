/**
 * `/robots.txt` generation (PRD section 27).
 *
 * The generated file allows crawling of all public content (`User-agent: *`
 * with `Allow: /`), disallows only private or non-content areas (API routes,
 * admin, account, cookbook and shopping pages in every supported locale —
 * never a blanket `Disallow: /`), and lists the absolute sitemap URL.
 *
 * Output is deterministic: default disallow entries are sorted, duplicates
 * removed, and the file ends with a newline. No clock or network access.
 */
import {
  SUPPORTED_LOCALES,
  type LocaleCode,
} from '../../i18n/locale.ts';
import { normalizeSiteBaseUrl } from './metadata.ts';
import { SITEMAP_FILE_NAME, buildSitemapUrl } from './sitemap.ts';

export const ROBOTS_FILE_NAME = 'robots.txt';

/** Locale-relative route prefixes that must not be indexed. */
export const PRIVATE_ROUTE_PREFIXES = ['admin', 'account', 'cookbook', 'shopping'] as const;

/** Default non-content paths, disallowed for every locale plus the API. */
export const DEFAULT_ROBOTS_DISALLOW: readonly string[] = Object.freeze([
  '/api/',
  ...SUPPORTED_LOCALES.flatMap((locale: LocaleCode) =>
    PRIVATE_ROUTE_PREFIXES.map((prefix) => `/${locale}/${prefix}`),
  ),
].sort());

export interface RobotsOptions {
  /** Site origin used to make the sitemap reference absolute. */
  readonly baseUrl?: string;
  /** Sitemap paths or absolute URLs. Defaults to `['/sitemap.xml']`. */
  readonly sitemapPaths?: readonly string[];
  /** Extra or replacement disallow paths (root-relative). */
  readonly disallow?: readonly string[];
  /** User-agent token. Defaults to `*`. */
  readonly userAgent?: string;
  /** When true, no disallow entries are emitted. Defaults to false. */
  readonly allowAll?: boolean;
}

function cleanLine(value: unknown): string {
  return typeof value === 'string'
    ? value.replace(/[\r\n]+/g, ' ').trim()
    : '';
}

function normalizeDisallow(paths: readonly string[] | undefined): readonly string[] {
  const source = paths === undefined ? DEFAULT_ROBOTS_DISALLOW : paths;
  const result: string[] = [];
  for (const raw of source) {
    const cleaned = cleanLine(raw);
    if (cleaned === '' || !cleaned.startsWith('/') || cleaned.startsWith('//')) continue;
    if (cleaned === '/') continue; // never block the whole site
    if (/[\s\\]/.test(cleaned) || cleaned.includes('..')) continue;
    if (!result.includes(cleaned)) result.push(cleaned);
  }
  return result.sort();
}

function normalizeSitemapPaths(
  baseUrl: string,
  sitemapPaths: readonly string[] | undefined,
): readonly string[] {
  const source =
    sitemapPaths === undefined || sitemapPaths.length === 0
      ? [`/${SITEMAP_FILE_NAME}`]
      : sitemapPaths;
  const result: string[] = [];
  for (const raw of source) {
    const cleaned = cleanLine(raw);
    if (cleaned === '') continue;
    let absolute: string | null = null;
    if (/^https?:\/\//i.test(cleaned)) {
      try {
        const url = new URL(cleaned);
        absolute = url.toString();
      } catch {
        absolute = null;
      }
    } else if (cleaned.startsWith('/') && !cleaned.startsWith('//')) {
      absolute = buildSitemapUrl(baseUrl, cleaned);
    }
    if (absolute !== null && !result.includes(absolute)) result.push(absolute);
  }
  if (result.length === 0) result.push(buildSitemapUrl(baseUrl));
  return result;
}

/**
 * Builds the complete `robots.txt` content.
 *
 * The file always contains a `User-agent` group with `Allow: /`, a sorted
 * list of disallowed private paths (unless `allowAll` is set) and one
 * absolute `Sitemap:` line per sitemap.
 */
export function buildRobotsTxt(options: RobotsOptions = {}): string {
  const baseUrl = normalizeSiteBaseUrl(options.baseUrl);
  const userAgent = cleanLine(options.userAgent) || '*';
  const disallow = options.allowAll === true ? [] : normalizeDisallow(options.disallow);
  const sitemaps = normalizeSitemapPaths(baseUrl, options.sitemapPaths);

  const lines: string[] = [
    '# robots.txt for Cookella',
    `# ${baseUrl}`,
    '',
    `User-agent: ${userAgent}`,
    'Allow: /',
  ];
  for (const path of disallow) {
    lines.push(`Disallow: ${path}`);
  }
  lines.push('');
  for (const sitemap of sitemaps) {
    lines.push(`Sitemap: ${sitemap}`);
  }
  return `${lines.join('\n')}\n`;
}
