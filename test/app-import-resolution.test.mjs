/**
 * Regression tests for App Router module resolution.
 *
 * The root page and every localized page use relative imports. A specifier
 * that climbs out of `src/` (for example `../../server/...` from
 * `src/app/page.tsx`) looks plausible as text but cannot resolve at build or
 * runtime, so these tests resolve every relative specifier on disk.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TEST_DIR, '..', 'src');
const APP_DIR = path.join(SRC_DIR, 'app');
const ROOT_PAGE = path.join(APP_DIR, 'page.tsx');

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else if (/\.(?:ts|tsx|mjs)$/.test(entry)) files.push(full);
  }
  return files;
}

function relativeSpecifiers(source) {
  const cleaned = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  const pattern = /(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g;
  const specifiers = [];
  for (const match of cleaned.matchAll(pattern)) specifiers.push(match[1]);
  return specifiers;
}

function resolves(fromFile, specifier) {
  const target = path.resolve(path.dirname(fromFile), specifier);
  return existsSync(target);
}

test('root page imports the negotiator from src/server, not above src/', () => {
  const source = readFileSync(ROOT_PAGE, 'utf8');
  const local = relativeSpecifiers(source);
  assert.ok(local.includes('../server/i18n/negotiation.ts'));
  assert.equal(local.some((specifier) => specifier.startsWith('../../')), false);

  for (const specifier of local) {
    assert.ok(resolves(ROOT_PAGE, specifier), `unresolved import ${specifier}`);
    const resolved = path.resolve(path.dirname(ROOT_PAGE), specifier);
    assert.ok(
      resolved.startsWith(SRC_DIR + path.sep),
      `import escapes src/: ${specifier} -> ${resolved}`,
    );
  }
});

test('every relative import in src/app resolves inside the src tree', () => {
  const files = walk(APP_DIR);
  assert.ok(files.length > 5);
  const failures = [];
  for (const file of files) {
    for (const specifier of relativeSpecifiers(readFileSync(file, 'utf8'))) {
      const resolved = path.resolve(path.dirname(file), specifier);
      if (!resolved.startsWith(SRC_DIR + path.sep) || !existsSync(resolved)) {
        failures.push(`${path.relative(SRC_DIR, file)} -> ${specifier}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});
