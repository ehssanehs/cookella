/**
 * Runtime resolution test for the root page's negotiator import.
 *
 * `app-import-resolution.test.mjs` checks specifiers as text and on disk. This
 * test goes one step further: it takes the exact named imports and specifier
 * written in `src/app/page.tsx`, resolves them from the page's own directory,
 * loads the target through Node's ESM loader and checks that every imported
 * symbol actually exists at runtime. A specifier that is off by one directory
 * level (for example `../../server/...` from `src/app/`) or points at a
 * non-module file fails here, not only during a full bundler build.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT_PAGE_URL = new URL('../src/app/page.tsx', import.meta.url);
const NEGOTIATION_URL = new URL('../src/server/i18n/negotiation.ts', import.meta.url);

function namedImportsMatching(source, specifierSuffix) {
  const pattern = /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(pattern)) {
    const [, bindings, specifier] = match;
    if (!specifier.endsWith(specifierSuffix)) continue;
    const names = bindings
      .split(',')
      .map((binding) => binding.trim())
      .filter((binding) => binding.length > 0)
      .map((binding) => binding.replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim());
    return { specifier, names };
  }
  return null;
}

test('root page negotiator import resolves from src/app and loads at runtime', async () => {
  const source = readFileSync(ROOT_PAGE_URL, 'utf8');
  const found = namedImportsMatching(source, 'i18n/negotiation.ts');
  assert.ok(found, 'page.tsx must import the negotiator');

  const { specifier, names } = found;
  assert.equal(specifier, '../server/i18n/negotiation.ts');
  assert.equal(specifier.startsWith('../../'), false, 'specifier must not escape src/');

  const resolved = new URL(specifier, ROOT_PAGE_URL);
  assert.equal(fileURLToPath(resolved), fileURLToPath(NEGOTIATION_URL));
  assert.ok(existsSync(fileURLToPath(resolved)));

  const module = await import(resolved.href);
  assert.ok(names.length > 0);
  for (const name of names) {
    assert.notEqual(module[name], undefined, `missing runtime export ${name}`);
  }

  assert.equal(typeof module.LOCALE_COOKIE_NAME, 'string');
  assert.equal(module.decideLocale({}), 'en');
  assert.equal(module.decideLocale({ cookieLocale: 'fa' }), 'fa');
  assert.equal(module.buildLocaleRedirectTarget('fa').startsWith('/fa'), true);
  assert.equal(module.buildLocaleRedirectTarget('en').startsWith('/en'), true);
});
