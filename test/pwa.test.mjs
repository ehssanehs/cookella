import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { SUPPORTED_LOCALES } from '../src/server/i18n/locale.ts';
import {
  DEFAULT_MANIFEST_FILE_NAME,
  PWA_BACKGROUND_COLOR,
  PWA_ICONS,
  PWA_THEME_COLOR,
  buildAllWebManifests,
  buildWebManifest,
  getManifestFileName,
  serializeWebManifest,
} from '../src/server/pwa/manifest.ts';
import {
  COOKING_MODE_ASSETS,
  DEFAULT_PRECACHE_ENTRIES,
  OFFLINE_PAGE_PATH,
  PrecacheError,
  buildPrecacheList,
  isDeterministicPrecacheList,
  isPrecacheError,
  isSameOriginPrecachePath,
  normalizePrecachePath,
} from '../src/server/pwa/precache.ts';
import {
  CACHE_NAME_PREFIX,
  SERVICE_WORKER_TEMPLATE_VERSION,
  buildServiceWorkerSource,
  formatCacheVersion,
  getCacheNames,
} from '../src/server/pwa/service-worker.ts';
import {
  OFFLINE_STORAGE_KEYS,
  OFFLINE_STORAGE_PREFIX,
  OFFLINE_STORAGE_SCHEMA_VERSION,
  OfflineStorageAdapter,
  OfflineStorageError,
  createMemoryStorage,
  createOfflineStorage,
  isOfflineStorageError,
  isStorageLike,
  resolveLocalStorage,
} from '../src/server/pwa/offline-storage.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const BUILD_SCRIPT = path.join(ROOT, 'scripts', 'build-pwa.mjs');
const VERSION = 'a1b2c3d4e5f6';

const EXTERNAL_HOST_PATTERN =
  /(?:[a-z][a-z0-9+.-]*:)?\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?/i;

function readPublic(...segments) {
  return readFileSync(path.join(PUBLIC_DIR, ...segments), 'utf8');
}

/* -------------------------------------------------------------------------- */
/* Manifest                                                                   */
/* -------------------------------------------------------------------------- */

test('web manifest is generated per locale with required fields', () => {
  for (const locale of SUPPORTED_LOCALES) {
    const manifest = buildWebManifest(locale);

    assert.equal(typeof manifest.name, 'string');
    assert.ok(manifest.name.length > 0);
    assert.equal(typeof manifest.short_name, 'string');
    assert.ok(manifest.short_name.length > 0);
    assert.equal(typeof manifest.theme_color, 'string');
    assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
    assert.equal(typeof manifest.background_color, 'string');
    assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
    assert.equal(manifest.theme_color, PWA_THEME_COLOR);
    assert.equal(manifest.background_color, PWA_BACKGROUND_COLOR);
    assert.equal(manifest.start_url, `/${locale}`);
    assert.equal(manifest.id, `/${locale}`);
    assert.equal(manifest.scope, '/');
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.lang, locale);
    assert.equal(manifest.dir, locale === 'fa' ? 'rtl' : 'ltr');

    assert.ok(Array.isArray(manifest.icons));
    assert.ok(manifest.icons.length >= 2);
    for (const icon of manifest.icons) {
      assert.equal(typeof icon.src, 'string');
      assert.ok(icon.src.startsWith('/'), 'icon src must be same-origin');
      assert.ok(!icon.src.startsWith('//'));
      assert.match(icon.sizes, /^\d+x\d+$/);
      assert.equal(icon.type, 'image/png');
      assert.ok(['any', 'maskable'].includes(icon.purpose));
    }
    assert.ok(manifest.icons.some((icon) => icon.purpose === 'maskable'));

    // Shortcuts are localized and same-origin as well.
    for (const shortcut of manifest.shortcuts) {
      assert.ok(shortcut.url.startsWith(`/${locale}/`));
    }
  }

  const fa = buildWebManifest('fa');
  assert.equal(fa.start_url, '/fa');
  assert.equal(fa.dir, 'rtl');
  assert.equal(fa.lang, 'fa');
  assert.notEqual(fa.name, buildWebManifest('en').name);

  // Locale-aware slug overrides keep the locale prefix.
  assert.equal(buildWebManifest('fa', { startUrl: '/cookbook' }).start_url, '/fa/cookbook');
  // External start_url overrides are ignored.
  assert.equal(buildWebManifest('en', { startUrl: 'https://evil.example/x' }).start_url, '/en');
  assert.equal(buildWebManifest('en', { startUrl: '//evil.example/x' }).start_url, '/en');
});

test('manifest file names and serialized JSON are stable and valid', () => {
  assert.equal(getManifestFileName('en'), 'manifest.en.webmanifest');
  assert.equal(getManifestFileName('fa'), 'manifest.fa.webmanifest');
  assert.equal(getManifestFileName('unknown'), 'manifest.en.webmanifest');
  assert.equal(DEFAULT_MANIFEST_FILE_NAME, 'manifest.webmanifest');

  for (const locale of SUPPORTED_LOCALES) {
    const text = serializeWebManifest(locale);
    assert.equal(text, serializeWebManifest(locale));
    assert.ok(text.endsWith('\n'));
    const parsed = JSON.parse(text);
    assert.equal(parsed.lang, locale);
  }

  const all = buildAllWebManifests();
  assert.deepEqual(Object.keys(all), ['en', 'fa']);
  assert.equal(Object.isFrozen(all), true);

  // Returned manifests are copies; mutating one does not affect the next.
  const first = buildWebManifest('en');
  first.icons[0].src = '/mutated.png';
  assert.equal(buildWebManifest('en').icons[0].src, PWA_ICONS[0].src);
});

/* -------------------------------------------------------------------------- */
/* Precache list                                                              */
/* -------------------------------------------------------------------------- */

test('precache list is deterministic, sorted, unique and same-origin only', () => {
  const first = buildPrecacheList();
  const second = buildPrecacheList();
  assert.deepEqual(first, second);
  assert.deepEqual(buildPrecacheList([...DEFAULT_PRECACHE_ENTRIES].reverse()), first);
  assert.equal(isDeterministicPrecacheList(first), true);

  const sorted = [...first].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(first, sorted);
  assert.equal(new Set(first).size, first.length);

  for (const entry of first) {
    assert.equal(typeof entry, 'string');
    assert.ok(entry.startsWith('/'), `${entry} must be root-relative`);
    assert.ok(!entry.startsWith('//'), `${entry} must not be protocol-relative`);
    assert.ok(!entry.includes('://'), `${entry} must not contain a scheme`);
    assert.ok(!entry.includes('\\'));
    assert.ok(!entry.includes('?') && !entry.includes('#'));
    assert.ok(!entry.split('/').includes('..'));
    assert.equal(isSameOriginPrecachePath(entry), true);
    // Same-origin paths must survive URL resolution on a dummy origin.
    assert.equal(new URL(entry, 'https://cookella.test').origin, 'https://cookella.test');
  }
});

test('precache list deduplicates and normalizes input', () => {
  const result = buildPrecacheList(['/b', '/a', '/b/', '/offline.html', '/a/']);
  assert.deepEqual([...result], ['/a', '/b', '/offline.html']);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(normalizePrecachePath('/'), '/');
  assert.equal(normalizePrecachePath('  /en/  '), '/en');
});

test('precache list rejects external, protocol-relative and malformed paths', () => {
  const bad = [
    'https://cdn.example/app.js',
    'http://cdn.example/app.js',
    '//cdn.example/app.js',
    'javascript:alert(1)',
    'data:text/plain,x',
    'relative/path.js',
    '/a/../b',
    '/a/./b',
    '/a//b',
    '/a?x=1',
    '/a#frag',
    '/a\\b',
    '',
    '   ',
    42,
    null,
  ];
  for (const value of bad) {
    assert.equal(isSameOriginPrecachePath(value), false, `expected ${String(value)} to be refused`);
    assert.throws(() => normalizePrecachePath(value), (error) => isPrecacheError(error));
  }

  assert.throws(
    () => buildPrecacheList(['/ok', 'https://cdn.example/x']),
    (error) => error instanceof PrecacheError && error.code === 'EXTERNAL_PRECACHE_PATH',
  );
  assert.throws(
    () => buildPrecacheList(['//cdn.example/x']),
    (error) => error instanceof PrecacheError && error.code === 'EXTERNAL_PRECACHE_PATH',
  );
  assert.throws(
    () => buildPrecacheList('/not-an-array'),
    (error) => isPrecacheError(error) && error.code === 'INVALID_PRECACHE_PATH',
  );
  assert.equal(isDeterministicPrecacheList(['/b', '/a']), false);
  assert.equal(isDeterministicPrecacheList(['/a', '/a']), false);
  assert.equal(isDeterministicPrecacheList(['https://cdn.example/x']), false);
});

test('precache list covers the app shell, cooking assets and offline page', () => {
  const list = buildPrecacheList();
  for (const required of [
    '/',
    '/en',
    '/fa',
    '/offline.html',
    '/manifest.webmanifest',
    '/manifest.en.webmanifest',
    '/manifest.fa.webmanifest',
    '/styles/pwa.css',
    '/scripts/cooking-mode.js',
    '/styles/cooking-mode.css',
  ]) {
    assert.ok(list.includes(required), `precache list is missing ${required}`);
  }
  for (const icon of PWA_ICONS) {
    assert.ok(list.includes(icon.src), `precache list is missing ${icon.src}`);
  }
  for (const asset of COOKING_MODE_ASSETS) {
    assert.ok(list.includes(asset));
  }
  assert.ok(list.includes(OFFLINE_PAGE_PATH));
});

/* -------------------------------------------------------------------------- */
/* Offline page                                                               */
/* -------------------------------------------------------------------------- */

test('offline fallback page exists in the repository and is precached', () => {
  const offlinePath = path.join(PUBLIC_DIR, 'offline.html');
  assert.equal(existsSync(offlinePath), true);

  const html = readFileSync(offlinePath, 'utf8');
  assert.match(html, /<html[^>]*lang="en"[^>]*dir="ltr"/);
  // Bilingual fallback: English and Persian (RTL) sections.
  assert.match(html, /You are offline/i);
  assert.match(html, /lang="fa" dir="rtl"/);
  assert.match(html, /آفلاین/);
  assert.ok(html.includes('/styles/pwa.css'));
  assert.ok(html.includes('/en') && html.includes('/fa'));
  assert.equal(EXTERNAL_HOST_PATTERN.test(html), false, 'offline page must not reference external hosts');

  assert.ok(buildPrecacheList().includes('/offline.html'));
  assert.equal(OFFLINE_PAGE_PATH, '/offline.html');
});

/* -------------------------------------------------------------------------- */
/* Service worker source                                                      */
/* -------------------------------------------------------------------------- */

test('service worker source contains a versioned cache name and activation cleanup', () => {
  const source = buildServiceWorkerSource({ version: VERSION });
  const caches = getCacheNames(VERSION);

  assert.equal(caches.version, `cookella-v${VERSION}`);
  assert.equal(formatCacheVersion(VERSION), `cookella-v${VERSION}`);
  assert.equal(caches.shell, `cookella-shell-cookella-v${VERSION}`);
  assert.equal(caches.recipes, `cookella-recipes-cookella-v${VERSION}`);
  assert.equal(caches.cooking, `cookella-cooking-cookella-v${VERSION}`);

  // RegExp-valid source with a versioned cache constant.
  assert.doesNotThrow(() => new Function(source));
  assert.match(source, new RegExp(`const CACHE_VERSION = 'cookella-v${VERSION}';`));
  assert.match(source, /const SHELL_CACHE = .*\+ CACHE_VERSION;/);
  assert.match(source, /const RECIPE_CACHE = .*\+ CACHE_VERSION;/);
  assert.match(source, /const COOKING_CACHE = .*\+ CACHE_VERSION;/);
  assert.match(source, /const RUNTIME_CACHE = .*\+ CACHE_VERSION;/);
  assert.ok(source.includes(CACHE_NAME_PREFIX));

  // Install precaches the shell list.
  assert.match(source, /addEventListener\('install'/);
  assert.match(source, /cache\.addAll\(PRECACHE_URLS\)/);

  // Activation lists caches, deletes stale ones and claims clients.
  assert.match(source, /addEventListener\('activate'/);
  assert.match(source, /caches\.keys\(\)/);
  assert.match(source, /caches\.delete\(key\)/);
  assert.match(source, /CURRENT_CACHES\.indexOf\(key\) === -1/);
  assert.match(source, /self\.clients\.claim\(\)/);
  assert.match(source, /self\.skipWaiting\(\)/);

  // Runtime strategies for saved recipe pages, cooking assets and messages.
  assert.match(source, /addEventListener\('fetch'/);
  assert.match(source, /RECIPE_PAGE_PATTERN/);
  assert.match(source, /COOKING_PAGE_PATTERN/);
  assert.match(source, /COOKING_ASSET_PATHS/);
  assert.match(source, /addEventListener\('message'/);
  assert.match(source, /data\.type === 'CACHE_URLS'/);
  assert.match(source, /ignoreSearch: true/);
  assert.ok(source.includes("const OFFLINE_URL = \"/offline.html\";"));

  // The embedded precache list equals the deterministic generator output.
  assert.ok(source.includes(JSON.stringify(buildPrecacheList(), null, 2)));

  // Distinct versions produce distinct cache names; same input is byte-identical.
  assert.notEqual(
    buildServiceWorkerSource({ version: VERSION }),
    buildServiceWorkerSource({ version: 'ffffffffffff' }),
  );
  assert.equal(
    buildServiceWorkerSource({ version: VERSION, precacheUrls: [...DEFAULT_PRECACHE_ENTRIES].reverse() }),
    source,
  );
  assert.throws(() => buildServiceWorkerSource({ version: 'bad version!' }), TypeError);
  assert.equal(SERVICE_WORKER_TEMPLATE_VERSION, '1');
});

/* -------------------------------------------------------------------------- */
/* Service worker runtime behaviour (VM harness)                              */
/* -------------------------------------------------------------------------- */

const ORIGIN = 'https://cookella.test';

class FakeResponse {
  constructor(body, init = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.statusText = init.statusText ?? '';
    this.headers = init.headers ?? {};
  }

  clone() {
    return new FakeResponse(this.body, {
      status: this.status,
      statusText: this.statusText,
      headers: this.headers,
    });
  }
}

function createWorkerHarness(source) {
  const stores = new Map();
  const listeners = new Map();
  const fetchLog = [];
  let offline = false;
  let skipped = false;
  let claimed = false;

  function normalizeKey(key) {
    const raw = typeof key === 'string' ? key : key.url;
    const url = new URL(raw, ORIGIN);
    return url.pathname + url.search;
  }

  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return {
        async addAll(urls) {
          for (const url of urls) {
            const response = await fakeFetch(url);
            if (!response || !response.ok) throw new Error(`precache failed for ${url}`);
            store.set(normalizeKey(url), response);
          }
        },
        async put(key, response) {
          store.set(normalizeKey(key), response);
        },
        async delete(key) {
          return store.delete(normalizeKey(key));
        },
        async match(key, options = {}) {
          return matchInStore(store, key, options);
        },
        async keys() {
          return [...store.keys()];
        },
      };
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name) {
      return stores.delete(name);
    },
    async match(key, options = {}) {
      for (const store of stores.values()) {
        const found = matchInStore(store, key, options);
        if (found) return found;
      }
      return undefined;
    },
  };

  function matchInStore(store, key, options) {
    const target = normalizeKey(key);
    if (store.has(target)) return store.get(target);
    if (options.ignoreSearch) {
      const pathOnly = target.split('?')[0];
      for (const [storedKey, response] of store.entries()) {
        if (storedKey.split('?')[0] === pathOnly) return response;
      }
    }
    return undefined;
  }

  async function fakeFetch(input) {
    const raw = typeof input === 'string' ? input : input.url;
    fetchLog.push(raw);
    if (offline) throw new Error('network unavailable');
    const url = new URL(raw, ORIGIN);
    if (url.pathname === '/offline.html') {
      return new FakeResponse('OFFLINE_PAGE_FALLBACK');
    }
    if (url.pathname === '/en/recipes/ghormeh-sabzi') {
      return new FakeResponse('RECIPE_PAGE_BODY');
    }
    if (url.pathname === '/styles/cooking-mode.css') {
      return new FakeResponse('COOKING_CSS_BODY');
    }
    return new FakeResponse(`PRECACHE:${url.pathname}`);
  }

  const self = {
    location: { origin: ORIGIN },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    skipWaiting() {
      skipped = true;
      return Promise.resolve();
    },
    clients: {
      claim() {
        claimed = true;
        return Promise.resolve();
      },
    },
  };

  vm.runInNewContext(source, { self, caches, fetch: fakeFetch, Response: FakeResponse, URL }, {
    filename: 'sw.js',
  });

  async function dispatch(type, event) {
    const waits = [];
    const response = { promise: undefined };
    const evt = {
      ...event,
      waitUntil(promise) {
        waits.push(Promise.resolve(promise));
      },
      respondWith(promise) {
        response.promise = Promise.resolve(promise);
      },
    };
    for (const handler of listeners.get(type) ?? []) handler(evt);
    await Promise.all(waits);
    if (response.promise !== undefined) await response.promise;
    return response.promise;
  }

  return {
    stores,
    fetchLog,
    dispatch,
    setOffline(value) {
      offline = value;
    },
    get skipped() {
      return skipped;
    },
    get claimed() {
      return claimed;
    },
  };
}

test('generated service worker installs, cleans old caches and serves offline', async () => {
  const source = buildServiceWorkerSource({ version: VERSION });
  const harness = createWorkerHarness(source);

  // A stale cache from a previous build plus an unrelated app's cache.
  harness.stores.set('cookella-shell-cookella-v000000000000', new Map([['/en', new FakeResponse('old')]]));
  harness.stores.set('other-app-cache', new Map([['/x', new FakeResponse('keep')]]));

  await harness.dispatch('install', {});
  assert.equal(harness.skipped, true);
  const shellName = `cookella-shell-cookella-v${VERSION}`;
  const shell = harness.stores.get(shellName);
  assert.ok(shell instanceof Map);
  for (const url of buildPrecacheList()) {
    assert.ok(shell.has(url), `install should precache ${url}`);
  }
  assert.equal(shell.get('/offline.html').body, 'OFFLINE_PAGE_FALLBACK');

  await harness.dispatch('activate', {});
  assert.equal(harness.claimed, true);
  assert.equal(harness.stores.has('cookella-shell-cookella-v000000000000'), false);
  assert.equal(harness.stores.has('other-app-cache'), true);
  assert.equal(harness.stores.has(shellName), true);

  // Ask the worker to runtime-cache a saved recipe page and cooking assets.
  const before = harness.fetchLog.length;
  await harness.dispatch('message', {
    data: {
      type: 'CACHE_URLS',
      urls: [
        '/en/recipes/ghormeh-sabzi',
        '/styles/cooking-mode.css',
        'https://evil.example/steal.js',
        '//evil.example/x',
        '/sw.js',
      ],
    },
  });
  const requested = harness.fetchLog.slice(before);
  assert.ok(requested.some((url) => url.endsWith('/en/recipes/ghormeh-sabzi')));
  assert.ok(requested.some((url) => url.endsWith('/styles/cooking-mode.css')));
  assert.equal(requested.some((url) => url.includes('evil.example')), false);
  assert.equal(requested.some((url) => url.endsWith('/sw.js')), false);

  const recipeCache = harness.stores.get(`cookella-recipes-cookella-v${VERSION}`);
  const cookingCache = harness.stores.get(`cookella-cooking-cookella-v${VERSION}`);
  assert.equal(recipeCache.get('/en/recipes/ghormeh-sabzi').body, 'RECIPE_PAGE_BODY');
  assert.equal(cookingCache.get('/styles/cooking-mode.css').body, 'COOKING_CSS_BODY');

  // Go offline: saved recipe page, cooking asset and offline fallback resolve.
  harness.setOffline(true);
  const savedResponse = await harness.dispatch('fetch', {
    request: { url: `${ORIGIN}/en/recipes/ghormeh-sabzi`, method: 'GET', mode: 'navigate' },
  });
  assert.equal(savedResponse.body, 'RECIPE_PAGE_BODY');

  const cookingResponse = await harness.dispatch('fetch', {
    request: {
      url: `${ORIGIN}/styles/cooking-mode.css`,
      method: 'GET',
      mode: 'no-cors',
      destination: 'style',
    },
  });
  assert.equal(cookingResponse.body, 'COOKING_CSS_BODY');

  const fallbackResponse = await harness.dispatch('fetch', {
    request: { url: `${ORIGIN}/en/never-visited`, method: 'GET', mode: 'navigate' },
  });
  assert.equal(fallbackResponse.body, 'OFFLINE_PAGE_FALLBACK');

  // External requests are ignored (worker does not respond).
  const external = await harness.dispatch('fetch', {
    request: { url: 'https://evil.example/x', method: 'GET', mode: 'cors' },
  });
  assert.equal(external, undefined);

  // Cached pages keep working if the offline page were missing.
  harness.stores.get(shellName).delete('/offline.html');
  const builtInFallback = await harness.dispatch('fetch', {
    request: { url: `${ORIGIN}/fa/unknown`, method: 'GET', mode: 'navigate' },
  });
  assert.equal(builtInFallback.status, 503);
  assert.match(builtInFallback.body, /You are offline/);
});

/* -------------------------------------------------------------------------- */
/* Build script                                                               */
/* -------------------------------------------------------------------------- */

function copyStaticPwaFiles(targetDir) {
  cpSync(path.join(PUBLIC_DIR, 'offline.html'), path.join(targetDir, 'offline.html'));
  cpSync(path.join(PUBLIC_DIR, 'styles'), path.join(targetDir, 'styles'), { recursive: true });
  cpSync(path.join(PUBLIC_DIR, 'scripts'), path.join(targetDir, 'scripts'), { recursive: true });
}

function runBuild(outDir) {
  const result = spawnSync(
    process.execPath,
    [BUILD_SCRIPT, '--out', outDir, '--quiet'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test('build script writes valid manifests, worker, icons and a report', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cookella-pwa-build-'));
  try {
    copyStaticPwaFiles(tmp);
    runBuild(tmp);

    const files = readFileSync(path.join(tmp, 'pwa-build.json'), 'utf8');
    const report = JSON.parse(files);
    assert.equal(report.schemaVersion, 1);
    assert.match(report.cacheVersion, /^cookella-v[0-9a-f]{12}$/);
    assert.equal(report.serviceWorker, '/sw.js');
    assert.equal(report.offlineUrl, '/offline.html');
    assert.deepEqual(report.precacheUrls, [...buildPrecacheList()]);
    assert.ok(report.precacheUrls.includes('/offline.html'));

    for (const locale of SUPPORTED_LOCALES) {
      const manifestText = readFileSync(path.join(tmp, getManifestFileName(locale)), 'utf8');
      const manifest = JSON.parse(manifestText);
      assert.equal(manifest.lang, locale);
      assert.equal(manifest.start_url, `/${locale}`);
      assert.equal(typeof manifest.name, 'string');
      assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0);
      assert.equal(typeof manifest.theme_color, 'string');
      assert.equal(typeof manifest.background_color, 'string');
      for (const icon of manifest.icons) {
        const iconPath = path.join(tmp, ...icon.src.replace(/^\/+/, '').split('/'));
        assert.equal(existsSync(iconPath), true, `icon file missing: ${icon.src}`);
        const bytes = readFileSync(iconPath);
        assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      }
    }

    const worker = readFileSync(path.join(tmp, 'sw.js'), 'utf8');
    assert.doesNotThrow(() => new Function(worker));
    assert.match(worker, /const CACHE_VERSION = 'cookella-v[0-9a-f]{12}';/);
    assert.ok(worker.includes('"/offline.html"'));
    assert.equal(EXTERNAL_HOST_PATTERN.test(worker), false);

    // Rebuilding in a second directory gives byte-identical output.
    const tmp2 = mkdtempSync(path.join(os.tmpdir(), 'cookella-pwa-build2-'));
    try {
      copyStaticPwaFiles(tmp2);
      runBuild(tmp2);
      for (const relative of [
        'sw.js',
        'pwa-build.json',
        'manifest.webmanifest',
        'manifest.en.webmanifest',
        'manifest.fa.webmanifest',
        'icons/icon-192.png',
        'icons/icon-512.png',
        'icons/icon-maskable-512.png',
        'icons/apple-touch-icon.png',
      ]) {
        assert.deepEqual(
          readFileSync(path.join(tmp, relative)),
          readFileSync(path.join(tmp2, relative)),
          `non-deterministic build output: ${relative}`,
        );
      }
    } finally {
      rmSync(tmp2, { recursive: true, force: true });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('generated artifacts checked into public/ are current and internally consistent', () => {
  for (const relative of [
    'manifest.webmanifest',
    'manifest.en.webmanifest',
    'manifest.fa.webmanifest',
    'sw.js',
    'pwa-build.json',
  ]) {
    assert.equal(existsSync(path.join(PUBLIC_DIR, relative)), true, `public/${relative} is missing`);
  }

  const defaultManifest = JSON.parse(readPublic(DEFAULT_MANIFEST_FILE_NAME));
  const enManifest = JSON.parse(readPublic('manifest.en.webmanifest'));
  assert.deepEqual(defaultManifest, enManifest);
  assert.equal(defaultManifest.start_url, '/en');

  const faManifest = JSON.parse(readPublic('manifest.fa.webmanifest'));
  assert.equal(faManifest.start_url, '/fa');
  assert.equal(faManifest.dir, 'rtl');

  const report = JSON.parse(readPublic('pwa-build.json'));
  assert.deepEqual(report.precacheUrls, [...buildPrecacheList()]);

  const sw = readPublic('sw.js');
  const version = report.cacheVersion.replace(/^cookella-v/, '');
  assert.equal(sw, buildServiceWorkerSource({ version, precacheUrls: report.precacheUrls }));

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cookella-pwa-fresh-'));
  try {
    copyStaticPwaFiles(tmp);
    runBuild(tmp);
    assert.equal(
      readFileSync(path.join(tmp, 'sw.js'), 'utf8'),
      sw,
      'public/sw.js is stale; run npm run pwa:build',
    );
    assert.equal(
      readFileSync(path.join(tmp, 'manifest.fa.webmanifest'), 'utf8'),
      readPublic('manifest.fa.webmanifest'),
      'public/manifest.fa.webmanifest is stale; run npm run pwa:build',
    );
    for (const icon of PWA_ICONS) {
      const relative = icon.src.replace(/^\/+/, '');
      assert.deepEqual(
        readFileSync(path.join(tmp, relative)),
        readFileSync(path.join(PUBLIC_DIR, relative)),
        `public/${relative} is stale; run npm run pwa:build`,
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* Source scan: no external hostnames                                         */
/* -------------------------------------------------------------------------- */

test('manifest, service worker and offline assets reference no external hostnames', () => {
  const texts = {
    'public/manifest.webmanifest': readPublic('manifest.webmanifest'),
    'public/manifest.en.webmanifest': readPublic('manifest.en.webmanifest'),
    'public/manifest.fa.webmanifest': readPublic('manifest.fa.webmanifest'),
    'public/sw.js': readPublic('sw.js'),
    'public/pwa-build.json': readPublic('pwa-build.json'),
    'public/offline.html': readPublic('offline.html'),
    'public/styles/pwa.css': readPublic('styles', 'pwa.css'),
    'public/styles/cooking-mode.css': readPublic('styles', 'cooking-mode.css'),
    'public/scripts/cooking-mode.js': readPublic('scripts', 'cooking-mode.js'),
    'src/server/pwa/manifest.ts': readFileSync(
      path.join(ROOT, 'src/server/pwa/manifest.ts'),
      'utf8',
    ),
    'src/server/pwa/precache.ts': readFileSync(
      path.join(ROOT, 'src/server/pwa/precache.ts'),
      'utf8',
    ),
    'src/server/pwa/service-worker.ts': readFileSync(
      path.join(ROOT, 'src/server/pwa/service-worker.ts'),
      'utf8',
    ),
  };

  for (const [name, text] of Object.entries(texts)) {
    assert.equal(
      EXTERNAL_HOST_PATTERN.test(text),
      false,
      `${name} references an external hostname`,
    );
    assert.ok(!/www\./i.test(text), `${name} references a www hostname`);
  }

  // The source worker generated with arbitrary valid versions stays clean too.
  assert.equal(EXTERNAL_HOST_PATTERN.test(buildServiceWorkerSource({ version: VERSION })), false);
  assert.equal(EXTERNAL_HOST_PATTERN.test(buildServiceWorkerSource({ version: 'ffffffffffff' })), false);
});

/* -------------------------------------------------------------------------- */
/* Offline storage adapter                                                    */
/* -------------------------------------------------------------------------- */

function fixedClock(startIso = '2026-01-01T10:00:00.000Z') {
  let current = Date.parse(startIso);
  const clock = () => new Date(current);
  clock.advance = (ms) => {
    current += ms;
  };
  return clock;
}

test('saved recipes are written to and read from local storage across reloads', () => {
  const storage = createMemoryStorage();
  const clock = fixedClock();
  const adapter = new OfflineStorageAdapter(storage, { now: clock });

  const snapshot = {
    title: 'Ghormeh Sabzi',
    servings: 4,
    ingredients: [
      { id: 'ing-1', name: 'Fresh fenugreek', quantity: 100, unit: 'g' },
      { id: 'ing-2', name: 'Dried limes', quantity: 4, unit: 'piece' },
    ],
    steps: [
      { id: 'step-1', text: 'Chop the herbs.' },
      { id: 'step-2', text: 'Simmer with lamb.' },
    ],
  };

  const saved = adapter.saveRecipe({
    id: 'ghormeh-sabzi',
    title: 'Ghormeh Sabzi',
    locale: 'fa',
    url: '/fa/recipes/ghormeh-sabzi',
    summary: 'Herb-rich Persian stew',
    tags: ['stew', 'persian', 'stew', '  '],
    snapshot,
  });

  assert.equal(saved.schemaVersion, OFFLINE_STORAGE_SCHEMA_VERSION);
  assert.equal(saved.locale, 'fa');
  assert.equal(saved.savedAt, '2026-01-01T10:00:00.000Z');
  assert.equal(saved.updatedAt, saved.savedAt);
  assert.deepEqual([...saved.tags], ['stew', 'persian']);
  assert.deepEqual(saved.snapshot, snapshot);

  // The raw localStorage entry is JSON under the documented key prefix.
  const raw = storage.getItem(`${OFFLINE_STORAGE_PREFIX}.saved-recipe.ghormeh-sabzi`);
  assert.equal(typeof raw, 'string');
  assert.equal(JSON.parse(raw).title, 'Ghormeh Sabzi');

  // A fresh adapter over the same storage simulates a page reload.
  const reloaded = new OfflineStorageAdapter(storage, { now: clock });
  const loaded = reloaded.getSavedRecipe('ghormeh-sabzi');
  assert.ok(loaded);
  assert.deepEqual(loaded.snapshot, snapshot);
  assert.equal(loaded.locale, 'fa');
  assert.equal(loaded.url, '/fa/recipes/ghormeh-sabzi');
  assert.equal(loaded.savedAt, saved.savedAt);
  assert.equal(reloaded.hasSavedRecipe('ghormeh-sabzi'), true);
  assert.equal(reloaded.hasSavedRecipe('missing'), false);

  // Mutating the returned snapshot does not mutate storage.
  loaded.snapshot.title = 'changed';
  assert.equal(reloaded.getSavedRecipe('ghormeh-sabzi').snapshot.title, 'Ghormeh Sabzi');

  // Re-saving preserves savedAt but refreshes title/updatedAt.
  clock.advance(60_000);
  const updated = reloaded.saveRecipe({
    id: 'ghormeh-sabzi',
    title: 'Ghormeh Sabzi (updated)',
    locale: 'fa',
    url: '/fa/recipes/ghormeh-sabzi',
    snapshot,
  });
  assert.equal(updated.savedAt, saved.savedAt);
  assert.equal(updated.updatedAt, '2026-01-01T10:01:00.000Z');
  assert.equal(updated.title, 'Ghormeh Sabzi (updated)');

  // A second recipe with an explicit savedAt sorts first.
  reloaded.saveRecipe({
    id: 'fesenjan',
    title: 'Fesenjan',
    locale: 'en',
    url: '/en/recipes/fesenjan',
    snapshot: { title: 'Fesenjan' },
    savedAt: '2026-01-02T00:00:00.000Z',
  });
  const list = reloaded.listSavedRecipes();
  assert.deepEqual(list.map((entry) => entry.id), ['fesenjan', 'ghormeh-sabzi']);
  assert.equal(reloaded.getSummary().savedRecipes, 2);

  assert.equal(reloaded.removeSavedRecipe('fesenjan'), true);
  assert.equal(reloaded.removeSavedRecipe('fesenjan'), false);
  assert.deepEqual(reloaded.listSavedRecipes().map((entry) => entry.id), ['ghormeh-sabzi']);

  assert.equal(reloaded.clearSavedRecipes(), 1);
  assert.deepEqual(reloaded.listSavedRecipes(), []);
});

test('an in-progress cooking session is written to and read from local storage', () => {
  const storage = createMemoryStorage();
  const clock = fixedClock();
  const adapter = new OfflineStorageAdapter(storage, { now: clock });

  const started = adapter.saveCookingSession({
    recipeId: 'ghormeh-sabzi',
    title: 'Ghormeh Sabzi',
    locale: 'fa',
    totalSteps: 6,
    currentStepIndex: 2,
    completedStepIds: ['step-1', 'step-2', 'step-2'],
    checkedIngredientIds: ['ing-1'],
    timers: [
      {
        id: 'timer-simmer',
        label: 'Simmer',
        durationSeconds: 3600,
        remainingSeconds: 2400,
        status: 'paused',
      },
    ],
    servings: 4,
  });

  assert.equal(started.schemaVersion, OFFLINE_STORAGE_SCHEMA_VERSION);
  assert.equal(started.status, 'in_progress');
  assert.equal(started.currentStepIndex, 2);
  assert.deepEqual([...started.completedStepIds], ['step-1', 'step-2']);
  assert.deepEqual([...started.checkedIngredientIds], ['ing-1']);
  assert.equal(started.timers[0].remainingSeconds, 2400);
  assert.equal(started.startedAt, '2026-01-01T10:00:00.000Z');

  // Simulate a reload while the user is still cooking.
  const reloaded = new OfflineStorageAdapter(storage, { now: clock });
  const restored = reloaded.getCookingSession('ghormeh-sabzi');
  assert.ok(restored);
  assert.equal(restored.currentStepIndex, 2);
  assert.equal(restored.totalSteps, 6);
  assert.equal(restored.locale, 'fa');
  assert.deepEqual([...restored.completedStepIds], ['step-1', 'step-2']);
  assert.equal(restored.timers[0].label, 'Simmer');

  // Resume: advance a step, check off another ingredient, run the timer.
  clock.advance(30_000);
  const resumed = reloaded.updateCookingSession('ghormeh-sabzi', {
    currentStepIndex: 3,
    completedStepIds: ['step-1', 'step-2', 'step-3'],
    checkedIngredientIds: ['ing-1', 'ing-2'],
    timers: [
      {
        id: 'timer-simmer',
        label: 'Simmer',
        durationSeconds: 3600,
        remainingSeconds: 2370,
        status: 'running',
      },
    ],
    servings: 2,
  });
  assert.equal(resumed.currentStepIndex, 3);
  assert.equal(resumed.startedAt, started.startedAt);
  assert.equal(resumed.updatedAt, '2026-01-01T10:00:30.000Z');
  assert.equal(resumed.status, 'in_progress');
  assert.equal(resumed.timers[0].status, 'running');
  assert.equal(resumed.servings, 2);
  assert.equal(reloaded.listInProgressCookingSessions().length, 1);

  // Save API also upserts partial updates and keeps startedAt.
  clock.advance(30_000);
  const upserted = reloaded.saveCookingSession({
    recipeId: 'ghormeh-sabzi',
    status: 'completed',
    currentStepIndex: 6,
  });
  assert.equal(upserted.status, 'completed');
  assert.equal(upserted.title, 'Ghormeh Sabzi');
  assert.equal(upserted.startedAt, started.startedAt);
  assert.equal(reloaded.listInProgressCookingSessions().length, 0);
  assert.equal(reloaded.getSummary().inProgressSessions, 0);
  assert.equal(reloaded.getSummary().cookingSessions, 1);

  // Multiple sessions are listed most recently updated first.
  clock.advance(30_000);
  reloaded.saveCookingSession({
    recipeId: 'fesenjan',
    title: 'Fesenjan',
    totalSteps: 4,
    currentStepIndex: 1,
  });
  assert.deepEqual(reloaded.listCookingSessions().map((entry) => entry.recipeId), [
    'fesenjan',
    'ghormeh-sabzi',
  ]);
  assert.equal(reloaded.removeCookingSession('fesenjan'), true);
  assert.equal(reloaded.removeCookingSession('fesenjan'), false);
  assert.equal(reloaded.clearCookingSessions(), 1);
  assert.deepEqual(reloaded.listCookingSessions(), []);

  // Saved recipes and cooking sessions are independent stores.
  reloaded.saveRecipe({ id: 'r1', title: 'R1', snapshot: { a: 1 } });
  reloaded.saveCookingSession({ recipeId: 'r1', title: 'R1', totalSteps: 2 });
  reloaded.clearCookingSessions();
  assert.equal(reloaded.hasSavedRecipe('r1'), true);
  reloaded.clearSavedRecipes();
  assert.equal(reloaded.getCookingSession('r1') !== null, false);
});

test('offline storage validates input and reports typed errors', () => {
  const storage = createMemoryStorage();
  const adapter = new OfflineStorageAdapter(storage);

  const snapshot = { title: 'Test' };
  assert.throws(
    () => adapter.saveRecipe({ id: '', title: 'X', snapshot }),
    (error) => isOfflineStorageError(error) && error.code === 'INVALID_INPUT',
  );
  assert.throws(
    () => adapter.saveRecipe({ id: 'x', title: '', snapshot }),
    (error) => isOfflineStorageError(error) && error.code === 'INVALID_INPUT',
  );
  assert.throws(
    () => adapter.saveRecipe({ id: 'x', title: 'X', url: 'https://evil.example/r', snapshot }),
    (error) => isOfflineStorageError(error) && error.code === 'INVALID_INPUT',
  );
  assert.throws(
    () => adapter.saveRecipe({ id: 'x', title: 'X', url: '//evil.example/r', snapshot }),
    (error) => isOfflineStorageError(error) && error.code === 'INVALID_INPUT',
  );
  assert.throws(
    () => adapter.saveRecipe({ id: 'x', title: 'X', snapshot: undefined }),
    (error) => isOfflineStorageError(error) && error.code === 'INVALID_INPUT',
  );
  const circular = {};
  circular.self = circular;
  assert.throws(
    () => adapter.saveRecipe({ id: 'x', title: 'X', snapshot: circular }),
    (error) => isOfflineStorageError(error) && error.code === 'INVALID_INPUT',
  );
  assert.throws(
    () => adapter.saveCookingSession({ recipeId: 'r', title: 'R', totalSteps: 3, currentStepIndex: 4 }),
    (error) => isOfflineStorageError(error) && error.code === 'INVALID_INPUT',
  );
  assert.throws(
    () => adapter.saveCookingSession({ recipeId: 'r', title: 'R', totalSteps: 3, currentStepIndex: 1.5 }),
    (error) => isOfflineStorageError(error) && error.code === 'INVALID_INPUT',
  );
  assert.throws(
    () =>
      adapter.saveCookingSession({
        recipeId: 'r',
        title: 'R',
        totalSteps: 3,
        timers: [
          { id: 't', label: 'T', durationSeconds: 10, remainingSeconds: 11, status: 'running' },
        ],
      }),
    (error) => isOfflineStorageError(error) && error.code === 'INVALID_INPUT',
  );
  assert.throws(
    () => adapter.updateCookingSession('missing', { currentStepIndex: 1 }),
    (error) => isOfflineStorageError(error) && error.code === 'NOT_FOUND',
  );

  // Corrupt or tampered records read back as null instead of throwing.
  storage.setItem(`${OFFLINE_STORAGE_KEYS.savedRecipePrefix}broken`, '{not valid json');
  storage.setItem(
    `${OFFLINE_STORAGE_KEYS.cookingSessionPrefix}broken`,
    JSON.stringify({ schemaVersion: 999, recipeId: 'broken' }),
  );
  assert.equal(adapter.getSavedRecipe('broken'), null);
  assert.equal(adapter.getCookingSession('broken'), null);
  storage.setItem(OFFLINE_STORAGE_KEYS.savedRecipeIndex, '{"not":"an array"}');
  assert.deepEqual(adapter.listSavedRecipes(), []);
  assert.deepEqual(adapter.listCookingSessions(), []);

  // Write failures (for example quota exceeded) surface as typed errors.
  const quotaStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {},
  };
  const failing = new OfflineStorageAdapter(quotaStorage);
  assert.throws(
    () => failing.saveRecipe({ id: 'x', title: 'X', snapshot }),
    (error) => error instanceof OfflineStorageError && error.code === 'STORAGE_WRITE_FAILED',
  );
  assert.throws(
    () => new OfflineStorageAdapter({}),
    (error) => error instanceof OfflineStorageError && error.code === 'STORAGE_UNAVAILABLE',
  );
});

test('storage factory and localStorage resolution are browser-safe', () => {
  const memory = createMemoryStorage({ 'seed': 'value' });
  assert.equal(isStorageLike(memory), true);
  assert.equal(isStorageLike(null), false);
  assert.equal(isStorageLike({}), false);

  assert.equal(resolveLocalStorage({ localStorage: memory }), memory);
  assert.equal(resolveLocalStorage({}), null);
  assert.equal(
    resolveLocalStorage({
      get localStorage() {
        throw new Error('blocked');
      },
    }),
    null,
  );

  const adapter = createOfflineStorage(memory);
  assert.ok(adapter instanceof OfflineStorageAdapter);
  adapter.saveRecipe({ id: 'r', title: 'Recipe', snapshot: { ok: true } });
  assert.equal(adapter.getSavedRecipe('r').title, 'Recipe');
});
