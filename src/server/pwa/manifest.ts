/**
 * Web app manifest builder for Cookella.
 *
 * Produces a locale-aware manifest (English and Persian) with a stable app
 * identity, theme colours, icons and a `start_url` pointing at the locale's
 * root. Every URL in the manifest is a same-origin, root-relative path; no
 * external hostname is ever emitted.
 */
import {
  LOCALES,
  SUPPORTED_LOCALES,
  buildLocalizedPath,
  resolveLocaleCode,
} from '../i18n/locale.ts';
import type { LocaleCode, TextDirection } from '../i18n/locale.ts';

export const PWA_APP_NAME = 'Cookella' as const;
export const PWA_THEME_COLOR = '#c2410c' as const;
export const PWA_BACKGROUND_COLOR = '#fff7ed' as const;
export const PWA_DISPLAY = 'standalone' as const;
export const PWA_ORIENTATION = 'any' as const;
export const PWA_SCOPE = '/' as const;

/** File name of the default (English) manifest served at `/manifest.webmanifest`. */
export const DEFAULT_MANIFEST_FILE_NAME = 'manifest.webmanifest' as const;

export interface WebManifestIcon {
  readonly src: string;
  readonly sizes: string;
  readonly type: string;
  readonly purpose: string;
}

export interface WebManifestShortcut {
  readonly name: string;
  readonly short_name?: string;
  readonly url: string;
  readonly icons?: readonly WebManifestIcon[];
}

export interface WebManifest {
  readonly id: string;
  readonly name: string;
  readonly short_name: string;
  readonly description: string;
  readonly lang: LocaleCode;
  readonly dir: TextDirection;
  readonly start_url: string;
  readonly scope: string;
  readonly display: string;
  readonly orientation: string;
  readonly theme_color: string;
  readonly background_color: string;
  readonly categories: readonly string[];
  readonly icons: readonly WebManifestIcon[];
  readonly shortcuts: readonly WebManifestShortcut[];
}

/** Icons referenced by every manifest; all are generated under `public/icons`. */
export const PWA_ICONS: readonly WebManifestIcon[] = Object.freeze([
  Object.freeze({
    src: '/icons/icon-192.png',
    sizes: '192x192',
    type: 'image/png',
    purpose: 'any',
  }),
  Object.freeze({
    src: '/icons/icon-512.png',
    sizes: '512x512',
    type: 'image/png',
    purpose: 'any',
  }),
  Object.freeze({
    src: '/icons/icon-maskable-512.png',
    sizes: '512x512',
    type: 'image/png',
    purpose: 'maskable',
  }),
  Object.freeze({
    src: '/icons/apple-touch-icon.png',
    sizes: '180x180',
    type: 'image/png',
    purpose: 'any',
  }),
]);

interface ManifestCopy {
  readonly name: string;
  readonly shortName: string;
  readonly description: string;
  readonly shortcuts: readonly {
    readonly name: string;
    readonly shortName: string;
    readonly path: string;
  }[];
}

const MANIFEST_COPY: Readonly<Record<LocaleCode, ManifestCopy>> = Object.freeze({
  en: Object.freeze({
    name: 'Cookella — Cook, Learn, Discover',
    shortName: 'Cookella',
    description:
      'International cooking education and food discovery: recipes, step-by-step tutorials and an offline cooking mode.',
    shortcuts: Object.freeze([
      Object.freeze({ name: 'Search recipes', shortName: 'Search', path: '/search' }),
      Object.freeze({ name: 'My cookbook', shortName: 'Cookbook', path: '/cookbook' }),
      Object.freeze({ name: 'Cooking mode', shortName: 'Cook', path: '/cooking' }),
    ]),
  }),
  fa: Object.freeze({
    name: 'کوکلا — آشپزی، یادگیری، کشف',
    shortName: 'کوکلا',
    description:
      'آموزش بین‌المللی آشپزی و کشف غذا: دستور پخت‌ها، آموزش گام‌به‌گام و حالت آشپزی آفلاین.',
    shortcuts: Object.freeze([
      Object.freeze({ name: 'جستجوی دستور پخت', shortName: 'جستجو', path: '/search' }),
      Object.freeze({ name: 'دفترچه آشپزی من', shortName: 'دفترچه', path: '/cookbook' }),
      Object.freeze({ name: 'حالت آشپزی', shortName: 'آشپزی', path: '/cooking' }),
    ]),
  }),
});

function cloneIcons(): WebManifestIcon[] {
  return PWA_ICONS.map((icon) => ({ ...icon }));
}

/** Manifest file name for a locale, e.g. `manifest.fa.webmanifest`. */
export function getManifestFileName(localeInput: unknown): string {
  const code = resolveLocaleCode(localeInput);
  return `manifest.${code}.webmanifest`;
}

export interface WebManifestOptions {
  /**
   * Optional override for `start_url`. Must be a same-origin, root-relative
   * path; an external or malformed value is ignored in favour of the locale
   * root. Any existing locale prefix is replaced with the manifest locale.
   */
  readonly startUrl?: string;
}

function resolveStartUrl(code: LocaleCode, startUrl: unknown): string {
  if (typeof startUrl === 'string') {
    const trimmed = startUrl.trim();
    if (
      trimmed.startsWith('/') &&
      !trimmed.startsWith('//') &&
      !trimmed.includes('\\') &&
      !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    ) {
      const pathOnly = trimmed.split(/[?#]/)[0] ?? '/';
      return buildLocalizedPath(pathOnly, code);
    }
  }
  return buildLocalizedPath('/', code);
}

/**
 * Builds the web app manifest for a locale. Unknown locales fall back to
 * English. The returned object is a fresh, mutable copy so callers can add
 * fields without affecting the shared icon definitions.
 */
export function buildWebManifest(
  localeInput: unknown,
  options: WebManifestOptions = {},
): WebManifest {
  const code = resolveLocaleCode(localeInput);
  const definition = LOCALES[code];
  const copy = MANIFEST_COPY[code];
  const startUrl = resolveStartUrl(code, options.startUrl);

  return {
    id: startUrl,
    name: copy.name,
    short_name: copy.shortName,
    description: copy.description,
    lang: code,
    dir: definition.direction,
    start_url: startUrl,
    scope: PWA_SCOPE,
    display: PWA_DISPLAY,
    orientation: PWA_ORIENTATION,
    theme_color: PWA_THEME_COLOR,
    background_color: PWA_BACKGROUND_COLOR,
    categories: ['food', 'lifestyle', 'education'],
    icons: cloneIcons(),
    shortcuts: copy.shortcuts.map((shortcut) => {
      const url = buildLocalizedPath(shortcut.path, code);
      return { name: shortcut.name, short_name: shortcut.shortName, url };
    }),
  };
}

/** Serializes a locale manifest as pretty-printed JSON with a trailing newline. */
export function serializeWebManifest(
  localeInput: unknown,
  options: WebManifestOptions = {},
): string {
  return `${JSON.stringify(buildWebManifest(localeInput, options), null, 2)}\n`;
}

/** Builds every supported locale manifest keyed by locale code. */
export function buildAllWebManifests(): Readonly<Record<LocaleCode, WebManifest>> {
  const result = {} as Record<LocaleCode, WebManifest>;
  for (const code of SUPPORTED_LOCALES) {
    result[code] = buildWebManifest(code);
  }
  return Object.freeze(result);
}
