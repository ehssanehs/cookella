#!/usr/bin/env node
/**
 * Build-time PWA generator for Cookella.
 *
 * Writes, deterministically and without any network access:
 *   - `manifest.webmanifest` (default, English) and
 *     `manifest.<locale>.webmanifest` for every supported locale,
 *   - the app icons referenced by the manifests (real PNG files),
 *   - `sw.js`, the versioned service worker with an embedded precache list,
 *   - `pwa-build.json`, a small report describing the build.
 *
 * Usage:
 *   node scripts/build-pwa.mjs [--out <dir>] [--quiet]
 *
 * `--out` defaults to `<project>/public`. Running twice with the same inputs
 * produces byte-identical files: there are no timestamps in any output and the
 * cache version is derived from a SHA-256 hash of the inputs.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

import { SUPPORTED_LOCALES } from '../src/server/i18n/locale.ts';
import {
  DEFAULT_MANIFEST_FILE_NAME,
  PWA_BACKGROUND_COLOR,
  PWA_ICONS,
  PWA_THEME_COLOR,
  getManifestFileName,
  serializeWebManifest,
} from '../src/server/pwa/manifest.ts';
import {
  DEFAULT_PRECACHE_ENTRIES,
  OFFLINE_PAGE_PATH,
  buildPrecacheList,
} from '../src/server/pwa/precache.ts';
import {
  CACHE_NAME_PREFIX,
  SERVICE_WORKER_FILE_NAME,
  SERVICE_WORKER_TEMPLATE_VERSION,
  buildServiceWorkerSource,
  formatCacheVersion,
} from '../src/server/pwa/service-worker.ts';

export const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_OUT_DIR = path.join(PROJECT_ROOT, 'public');
export const BUILD_REPORT_FILE_NAME = 'pwa-build.json';
export const BUILD_SCHEMA_VERSION = 1;

/* -------------------------------------------------------------------------- */
/* Minimal deterministic PNG encoder (no dependencies)                        */
/* -------------------------------------------------------------------------- */

function parseHexColor(hex) {
  const value = hex.replace('#', '');
  return [
    parseInt(value.slice(0, 2), 16),
    parseInt(value.slice(2, 4), 16),
    parseInt(value.slice(4, 6), 16),
  ];
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crcBuffer]);
}

/**
 * Renders a simple solid-background icon with a centred accent disc. The
 * drawing is fully deterministic (integer rasterisation, no anti-aliasing),
 * so rebuilding produces identical bytes.
 */
function createIconPng(size, variant) {
  const background = parseHexColor(PWA_THEME_COLOR);
  const accent = parseHexColor(PWA_BACKGROUND_COLOR);
  const radius = variant === 'maskable' ? size * 0.24 : size * 0.3;
  const centreX = size / 2;
  const centreY = size / 2;

  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter type: None
    for (let x = 0; x < size; x += 1) {
      const dx = x + 0.5 - centreX;
      const dy = y + 0.5 - centreY;
      const inside = dx * dx + dy * dy <= radius * radius;
      const [r, g, b] = inside ? accent : background;
      const offset = rowStart + 1 + x * 4;
      raw[offset] = r;
      raw[offset + 1] = g;
      raw[offset + 2] = b;
      raw[offset + 3] = 255;
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // colour type: RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const ICON_SIZES = Object.freeze({
  '/icons/icon-192.png': { size: 192, variant: 'any' },
  '/icons/icon-512.png': { size: 512, variant: 'any' },
  '/icons/icon-maskable-512.png': { size: 512, variant: 'maskable' },
  '/icons/apple-touch-icon.png': { size: 180, variant: 'any' },
});

function iconSpecFor(src) {
  const spec = ICON_SIZES[src];
  if (spec === undefined) {
    throw new Error(`No icon renderer is configured for ${src}.`);
  }
  return spec;
}

/* -------------------------------------------------------------------------- */
/* Build                                                                      */
/* -------------------------------------------------------------------------- */

function publicPathToFile(rootDir, urlPath) {
  if (urlPath === '/' || urlPath === '/en' || urlPath === '/fa') return null;
  const clean = urlPath.replace(/^\/+/, '');
  if (clean === '' || clean.includes('..')) return null;
  return path.join(rootDir, ...clean.split('/'));
}

function writeText(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function readIfFile(filePath) {
  if (filePath === null) return null;
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return null;
    return readFileSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Generates every PWA artifact into `outDir` and returns the build report.
 */
export function buildPwa(options = {}) {
  const outDir = path.resolve(options.outDir ?? DEFAULT_OUT_DIR);
  mkdirSync(outDir, { recursive: true });

  /* 1. Icons ------------------------------------------------------------ */
  for (const icon of PWA_ICONS) {
    const spec = iconSpecFor(icon.src);
    const filePath = publicPathToFile(outDir, icon.src);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, createIconPng(spec.size, spec.variant));
  }

  /* 2. Manifests -------------------------------------------------------- */
  const manifestFiles = [];
  for (const locale of SUPPORTED_LOCALES) {
    const fileName = getManifestFileName(locale);
    const content = serializeWebManifest(locale);
    writeText(path.join(outDir, fileName), content);
    manifestFiles.push({ locale, fileName, path: `/${fileName}` });
  }
  const defaultManifest = serializeWebManifest('en');
  writeText(path.join(outDir, DEFAULT_MANIFEST_FILE_NAME), defaultManifest);
  manifestFiles.unshift({
    locale: 'en',
    fileName: DEFAULT_MANIFEST_FILE_NAME,
    path: `/${DEFAULT_MANIFEST_FILE_NAME}`,
  });

  /* 3. Precache list and version --------------------------------------- */
  const precacheUrls = buildPrecacheList(DEFAULT_PRECACHE_ENTRIES);

  const hasher = createHash('sha256');
  hasher.update(`cookella-pwa-template-v${SERVICE_WORKER_TEMPLATE_VERSION}\n`);
  hasher.update('precache:\n');
  for (const url of precacheUrls) hasher.update(`${url}\n`);
  hasher.update('files:\n');
  for (const url of precacheUrls) {
    const filePath = publicPathToFile(outDir, url);
    const bytes = readIfFile(filePath);
    if (bytes !== null) {
      hasher.update(`${url}\n`);
      hasher.update(bytes);
      hasher.update('\n');
    }
  }
  const version = hasher.digest('hex').slice(0, 12);

  /* 4. Service worker --------------------------------------------------- */
  const workerSource = buildServiceWorkerSource({ version, precacheUrls });
  writeText(path.join(outDir, SERVICE_WORKER_FILE_NAME), workerSource);

  /* 5. Build report ----------------------------------------------------- */
  const report = {
    schemaVersion: BUILD_SCHEMA_VERSION,
    cacheVersion: formatCacheVersion(version),
    cachePrefix: CACHE_NAME_PREFIX,
    serviceWorker: `/${SERVICE_WORKER_FILE_NAME}`,
    offlineUrl: OFFLINE_PAGE_PATH,
    precacheUrls: [...precacheUrls],
    manifests: manifestFiles,
  };
  writeText(
    path.join(outDir, BUILD_REPORT_FILE_NAME),
    `${JSON.stringify(report, null, 2)}\n`,
  );

  return report;
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const result = { outDir: DEFAULT_OUT_DIR, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      const value = argv[i + 1];
      if (value === undefined || value === '') {
        throw new Error('--out requires a directory path.');
      }
      result.outDir = path.resolve(value);
      i += 1;
    } else if (arg.startsWith('--out=')) {
      result.outDir = path.resolve(arg.slice('--out='.length));
    } else if (arg === '--quiet') {
      result.quiet = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return result;
}

function isMainModule() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const report = buildPwa({ outDir: args.outDir });
    if (!args.quiet) {
      process.stdout.write(
        `PWA build complete: ${report.cacheVersion}, ${report.precacheUrls.length} precached paths, ${report.manifests.length} manifests.\n`,
      );
    }
  } catch (error) {
    process.stderr.write(
      `PWA build failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
