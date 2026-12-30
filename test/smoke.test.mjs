/**
 * App-shell smoke checks.
 *
 * These guard the gaps that unit tests of the domain layer cannot see: without
 * a root layout Next.js refuses to build, without the proxy the document has no
 * `lang`/`dir`, and a package script that is not a real Next build hides all of
 * that from CI. They are source-level assertions on purpose, so they run in the
 * same offline `node --test` pass as the rest of the suite.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));

test('root layout renders <html lang dir> from the locale helpers', () => {
  const layout = read('src/app/layout.tsx');
  assert.match(layout, /<html\s+lang=\{lang\}\s+dir=\{dir\}>/);
  assert.match(layout, /getHtmlAttributes/);
  assert.match(layout, /<body/);
});

test('the proxy resolves the locale from the path for the root layout', () => {
  const proxy = read('src/proxy.ts');
  assert.match(proxy, /localeFromPathname/);
  assert.match(proxy, /x-cookella-locale/);
});

test('next.config exists and the build/start scripts are real Next commands', () => {
  assert.ok(
    existsSync(path.join(ROOT, 'next.config.mjs')) ||
      existsSync(path.join(ROOT, 'next.config.ts')),
    'next.config is required for headers and build settings',
  );
  assert.match(pkg.scripts.build, /next build/);
  assert.match(pkg.scripts.start, /^next start/);
  assert.ok(pkg.engines?.node, 'package.json declares the supported Node range');
});

test('localized homepage, sitemap and robots routes exist', () => {
  for (const rel of [
    'src/app/[locale]/page.tsx',
    'src/app/robots.txt/route.ts',
    'src/app/sitemap.xml/route.ts',
  ]) {
    assert.ok(existsSync(path.join(ROOT, rel)), `${rel} must exist`);
  }
});
