/**
 * README documentation contract.
 *
 * The README is the operator-facing entry document for Cookella. These tests
 * pin the acceptance criteria for it:
 *
 *  - every npm script declared in package.json is documented (appears as a
 *    runnable `npm ...` command),
 *  - install, dev, build, start, test, seed, db:migrate, backup and restore
 *    are all covered,
 *  - the database file location (./data/cookella.db) and the reset procedure
 *    are stated,
 *  - every seeded demo account is listed with its role and credential, and
 *    the admin login path is identified,
 *  - the local payment and AI providers are described,
 *  - an explicit sentence states that AI-generated cooking videos are out of
 *    scope.
 *
 * Credentials are cross-checked against the constants exported by
 * scripts/seed.ts so the document cannot drift from what seeding creates.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ADMIN_PASSWORD, DEMO_PASSWORD } from '../scripts/seed.ts';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const PACKAGE_JSON = JSON.parse(
  readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
);
const README = readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');

/** Every script key in package.json must appear as a runnable npm command. */
test('README documents every npm script declared in package.json', () => {
  const scripts = Object.keys(PACKAGE_JSON.scripts ?? {});
  assert.ok(scripts.length > 0, 'package.json declares no scripts');
  for (const name of scripts) {
    const documented =
      README.includes(`npm run ${name}`) || README.includes(`npm ${name}`);
    assert.ok(
      documented,
      `README.md does not document the "${name}" script (expected \`npm run ${name}\` or \`npm ${name}\`)`,
    );
  }
});

/** The specific workflow commands required by the project brief. */
test('README documents install, dev, build, start, test, seed, db:migrate, backup and restore', () => {
  for (const command of [
    'npm install',
    'npm run dev',
    'npm run build',
    'npm start',
    'npm test',
    'npm run seed',
    'npm run db:migrate',
    'npm run backup',
    'npm run restore',
  ]) {
    assert.ok(
      README.includes(command),
      `README.md is missing the \`${command}\` command`,
    );
  }
});

/** The database location and how to reset it must be stated. */
test('README states the database location and the reset procedure', () => {
  assert.match(README, /data\/cookella\.db/, 'database path not documented');
  assert.match(
    README,
    /##\s*Database/i,
    'no dedicated database section in README.md',
  );
  assert.match(
    README,
    /reset/i,
    'README.md does not explain how to reset the database',
  );
  // Reset must describe deleting the file (plus sidecars) and re-seeding.
  assert.match(
    README,
    /delete `data\/cookella\.db`/i,
    'reset instructions do not say to delete data/cookella.db',
  );
  assert.match(
    README,
    /COOKELLA_DB/,
    'database path override (COOKELLA_DB) not documented',
  );
});

/** Every seeded demo account must be listed with role and credential. */
test('README lists every demo account with its role and credential', () => {
  const expectedAccounts = [
    ['admin@cookella.example', /super admin|super_admin/i],
    ['editor@cookella.example', /editor/i],
    ['moderator@cookella.example', /moderator/i],
    ['translator@cookella.example', /translator/i],
    ['demo@cookella.example', /\buser\b/i],
    ['chef@cookella.example', /creator/i],
  ];
  for (const [email, rolePattern] of expectedAccounts) {
    const line = README.split('\n').find((l) => l.includes(email));
    assert.ok(line, `README.md does not list the demo account ${email}`);
    assert.match(
      line,
      rolePattern,
      `the ${email} row in README.md does not state its role`,
    );
  }
  // Credentials must match what the seeder actually stores.
  assert.ok(
    README.includes(ADMIN_PASSWORD),
    `README.md does not state the admin password (${ADMIN_PASSWORD})`,
  );
  assert.ok(
    README.includes(DEMO_PASSWORD),
    `README.md does not state the demo password (${DEMO_PASSWORD})`,
  );
  // Both passwords must appear next to their accounts, not only in prose.
  for (const [email, password] of [
    ['admin@cookella.example', ADMIN_PASSWORD],
    ['demo@cookella.example', DEMO_PASSWORD],
  ]) {
    const line = README.split('\n').find((l) => l.includes(email));
    assert.ok(
      line?.includes(password),
      `the ${email} row in README.md does not include its credential`,
    );
  }
});

/** The admin login path must be identified. */
test('README identifies the admin login path', () => {
  assert.match(
    README,
    /\/en\/login/,
    'English login path (/en/login) not documented',
  );
  assert.match(
    README,
    /Admin login path/i,
    'no explicit admin login path statement',
  );
  assert.match(
    README,
    /api\/auth\/login/,
    'the local login handler (/api/auth/login) not documented',
  );
});

/** Local payment and AI providers must be described. */
test('README describes the local payment and AI providers', () => {
  assert.match(
    README,
    /LocalPaymentProvider/,
    'local payment provider not documented',
  );
  assert.match(
    README,
    /PaymentProvider/,
    'payment adapter interface not documented',
  );
  assert.match(
    README,
    /local-deterministic/,
    'deterministic local AI provider not documented',
  );
  assert.match(
    README,
    /provider-agnostic/i,
    'provider-agnostic AI adapter statement missing',
  );
  // Neither provider may be described as calling an external network.
  assert.match(
    README,
    /never calls a\s*\n?\s*payment network or an external AI service/i,
    'offline guarantee for the local providers not stated',
  );
});

/** AI-generated cooking videos must be explicitly out of scope. */
test('README states AI-generated cooking videos are out of scope', () => {
  assert.match(
    README,
    /AI-generated cooking videos are out of scope/i,
    'explicit out-of-scope sentence for AI-generated cooking videos missing',
  );
  assert.match(
    README,
    /no video asset is created, rendered or stored/i,
    'video deferral does not rule out creating/rendering/storing video assets',
  );
});
