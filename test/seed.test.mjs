import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  ADMIN_PASSWORD,
  ADMIN_PASSWORD_HASH,
  DEMO_PASSWORD,
  DEMO_PASSWORD_HASH,
  DEFAULT_DB_PATH,
  SEEDED_TABLES,
  TRANSLATION_REVIEWED_AT,
  applySeed,
  parseSeedArgs,
  runSeed,
  upsertByCode,
  upsertByKey,
  upsertBySlug,
  upsertRow,
} from '../scripts/seed.ts';
import { COOKELLA_TABLES } from '../src/db/schema.ts';
import { runMigrations } from '../src/lib/db/migrator.ts';
import { verifyPasswordSync } from '../src/server/domain/auth/passwords.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

function makeTempDir() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-seed-'));
  return {
    root,
    dbPath: path.join(root, 'nested', 'cookella.db'),
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function openReadOnly(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true });
}

function tableCounts(dbPath, tables) {
  const db = openReadOnly(dbPath);
  try {
    const counts = {};
    for (const table of tables) {
      counts[table] = Number(
        db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
      );
    }
    return counts;
  } finally {
    db.close();
  }
}

function schemaTables(dbPath) {
  const db = openReadOnly(dbPath);
  try {
    return db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all()
      .map((row) => String(row.name));
  } finally {
    db.close();
  }
}

function runSeedCli(args) {
  return spawnSync(
    process.execPath,
    ['scripts/node-run.mjs', 'scripts/seed.ts', ...args],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
}

/* -------------------------------------------------------------------------- */
/* 1. CLI against a fresh temporary database                                  */
/* -------------------------------------------------------------------------- */

test('npm run seed against a fresh temporary database exits 0 and creates every schema table', () => {
  const tmp = makeTempDir();
  try {
    assert.equal(existsSync(tmp.dbPath), false);

    const run = spawnSync(
      'npm',
      ['run', '--silent', 'seed', '--', '--db', tmp.dbPath],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(run.status, 0, `seed failed:\n${run.stderr}`);
    assert.ok(existsSync(tmp.dbPath), 'database file must be created');

    const report = JSON.parse(run.stdout);
    assert.equal(report.database, tmp.dbPath);
    assert.equal(report.dryRun, false);
    assert.equal(report.migrations.applied.length, 8);
    assert.deepEqual(report.migrations.skipped, []);
    assert.ok(report.totals.inserted > 0);

    // Every application table from the canonical schema exists.
    const present = new Set(schemaTables(tmp.dbPath));
    for (const table of COOKELLA_TABLES) {
      assert.equal(present.has(table), true, `missing schema table: ${table}`);
    }
    assert.equal(present.has('schema_migrations'), true);

    // Every seeded table received rows.
    const counts = tableCounts(tmp.dbPath, SEEDED_TABLES);
    for (const table of SEEDED_TABLES) {
      assert.ok(counts[table] > 0, `${table} should be seeded`);
    }

    // The summary's per-entity totals equal the actual row counts.
    for (const entity of report.entities) {
      assert.equal(
        entity.total,
        counts[entity.table],
        `summary mismatch for ${entity.entity}`,
      );
    }

    // Spot-check the bilingual catalogue and demo accounts.
    const db = openReadOnly(tmp.dbPath);
    try {
      const iran = db
        .prepare('SELECT name_en, name_fa, slug FROM countries WHERE code = ?')
        .get('IR');
      assert.deepEqual(
        { name_en: iran.name_en, name_fa: iran.name_fa, slug: iran.slug },
        { name_en: 'Iran', name_fa: 'ایران', slug: 'iran' },
      );

      const recipe = db
        .prepare(
          'SELECT name_en, name_fa, status, difficulty, servings FROM recipes WHERE slug = ?',
        )
        .get('ghormeh-sabzi');
      assert.equal(recipe.status, 'published');
      assert.equal(recipe.name_fa, 'قورمه‌سبزی');
      assert.ok(recipe.name_en.length > 0);

      const ingredientCount = Number(
        db
          .prepare(
            'SELECT COUNT(*) AS n FROM ingredients i JOIN recipes r ON r.id = i.recipe_id WHERE r.slug = ?',
          )
          .get('ghormeh-sabzi').n,
      );
      const stepCount = Number(
        db
          .prepare(
            'SELECT COUNT(*) AS n FROM steps s JOIN recipes r ON r.id = s.recipe_id WHERE r.slug = ?',
          )
          .get('ghormeh-sabzi').n,
      );
      assert.ok(ingredientCount >= 8, 'recipe should have structured ingredients');
      assert.ok(stepCount >= 4, 'recipe should have ordered steps');

      // Every recipe has both an English and a Persian translation record.
      const locales = db
        .prepare(
          'SELECT DISTINCT locale FROM recipe_translations ORDER BY locale',
        )
        .all()
        .map((row) => String(row.locale));
      assert.deepEqual(locales, ['en', 'fa']);

      const reviewed = db
        .prepare(
          'SELECT COUNT(*) AS n FROM recipe_translations WHERE status = ? AND reviewed_by IS NOT NULL AND reviewed_at = ?',
        )
        .get('approved', TRANSLATION_REVIEWED_AT).n;
      assert.equal(Number(reviewed), Number(report.entities.find((e) => e.entity === 'recipe_translations').total));

      // Plans and prices.
      const plans = db
        .prepare('SELECT code, tier FROM plans ORDER BY code')
        .all()
        .map((row) => ({ code: String(row.code), tier: String(row.tier) }));
      assert.deepEqual(plans, [
        { code: 'free', tier: 'free' },
        { code: 'premium_annual', tier: 'premium' },
        { code: 'premium_monthly', tier: 'premium' },
      ]);
      const premiumPrices = Number(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM plan_prices p JOIN plans pl ON pl.id = p.plan_id WHERE pl.code IN ('premium_monthly', 'premium_annual')",
          )
          .get().n,
      );
      assert.ok(premiumPrices >= 8, 'premium plans should have monthly/annual prices');

      // Demo credentials match the documented passwords.
      const admin = db
        .prepare('SELECT role, password_hash FROM users WHERE email = ?')
        .get('admin@cookella.example');
      assert.equal(admin.role, 'super_admin');
      assert.equal(verifyPasswordSync(ADMIN_PASSWORD, admin.password_hash), true);

      const demo = db
        .prepare('SELECT role, password_hash FROM users WHERE email = ?')
        .get('demo@cookella.example');
      assert.equal(demo.role, 'user');
      assert.equal(verifyPasswordSync(DEMO_PASSWORD, demo.password_hash), true);
      assert.equal(verifyPasswordSync('wrong-password', demo.password_hash), false);
    } finally {
      db.close();
    }
  } finally {
    tmp.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* 2. Upsert helpers                                                          */
/* -------------------------------------------------------------------------- */

test('upsertBySlug updates the existing row identified by slug instead of inserting a duplicate', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db);

    const insert = upsertBySlug(db, 'categories', 'test-category', {
      name_en: 'Test Category',
      name_fa: 'دسته آزمایشی',
      description_en: 'First version',
      description_fa: 'نسخه نخست',
      is_active: 1,
      sort_order: 1,
    });
    assert.equal(insert.status, 'inserted');
    assert.equal(typeof insert.id, 'number');

    // Same payload: nothing to write.
    const repeat = upsertBySlug(db, 'categories', 'test-category', {
      name_en: 'Test Category',
      name_fa: 'دسته آزمایشی',
      description_en: 'First version',
      description_fa: 'نسخه نخست',
      is_active: 1,
      sort_order: 1,
    });
    assert.equal(repeat.status, 'unchanged');
    assert.equal(repeat.id, insert.id);

    // Changed payload: updated in place, same id, still one row.
    const update = upsertBySlug(db, 'categories', 'test-category', {
      name_en: 'Renamed Category',
      name_fa: 'دسته تغییرنام‌یافته',
      description_en: 'Second version',
      description_fa: 'نسخه دوم',
      is_active: 1,
      sort_order: 1,
    });
    assert.equal(update.status, 'updated');
    assert.equal(update.id, insert.id);

    const rows = db
      .prepare('SELECT id, slug, name_en, name_fa, description_en FROM categories WHERE slug = ?')
      .all('test-category');
    assert.equal(rows.length, 1, 'no duplicate row may be inserted');
    assert.deepEqual(
      {
        id: Number(rows[0].id),
        slug: String(rows[0].slug),
        name_en: String(rows[0].name_en),
        name_fa: String(rows[0].name_fa),
        description_en: String(rows[0].description_en),
      },
      {
        id: insert.id,
        slug: 'test-category',
        name_en: 'Renamed Category',
        name_fa: 'دسته تغییرنام‌یافته',
        description_en: 'Second version',
      },
    );
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM categories').get().n), 1);

    // Partial update leaves unspecified columns intact.
    const partial = upsertBySlug(db, 'categories', 'test-category', { sort_order: 7 });
    assert.equal(partial.status, 'updated');
    const afterPartial = db
      .prepare('SELECT name_en, sort_order FROM categories WHERE slug = ?')
      .get('test-category');
    assert.equal(afterPartial.name_en, 'Renamed Category');
    assert.equal(Number(afterPartial.sort_order), 7);

    // Keyed by code and by single key column.
    const country = upsertByCode(db, 'countries', 'ZZ', {
      slug: 'test-land',
      name_en: 'Test Land',
      name_fa: 'سرزمین آزمایشی',
    });
    assert.equal(country.status, 'inserted');
    const countryUpdate = upsertByCode(db, 'countries', 'ZZ', {
      slug: 'test-land',
      name_en: 'Test Land Updated',
      name_fa: 'سرزمین آزمایشی',
    });
    assert.equal(countryUpdate.status, 'updated');
    assert.equal(countryUpdate.id, country.id);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM countries WHERE code = 'ZZ'").get().n), 1);

    const config = upsertByKey(db, 'config', 'key', 'feature_flag', {
      value: 'false',
      value_type: 'boolean',
    });
    assert.equal(config.status, 'inserted');
    const configUpdate = upsertByKey(db, 'config', 'key', 'feature_flag', {
      value: 'true',
      value_type: 'boolean',
    });
    assert.equal(configUpdate.status, 'updated');
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM config WHERE key = 'feature_flag'").get().n), 1);
    assert.equal(db.prepare("SELECT value FROM config WHERE key = 'feature_flag'").get().value, 'true');

    // Composite key row (recipe_tags has no id column).
    db.prepare(
      "INSERT INTO recipes (slug, name_en, name_fa) VALUES ('r1', 'R1', 'ر۱')",
    ).run();
    const recipeId = Number(db.prepare("SELECT id FROM recipes WHERE slug = 'r1'").get().id);
    db.prepare(
      "INSERT INTO tags (slug, name_en, name_fa) VALUES ('quick', 'Quick', 'سریع')",
    ).run();
    const tagId = Number(db.prepare("SELECT id FROM tags WHERE slug = 'quick'").get().id);
    const tagLink = upsertRow(db, 'recipe_tags', { recipe_id: recipeId, tag_id: tagId }, {});
    assert.equal(tagLink.status, 'inserted');
    assert.equal(tagLink.id, null);
    const tagLinkAgain = upsertRow(db, 'recipe_tags', { recipe_id: recipeId, tag_id: tagId }, {});
    assert.equal(tagLinkAgain.status, 'unchanged');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM recipe_tags').get().n), 1);
  } finally {
    db.close();
  }
});

test('upsertRow rejects unknown tables and columns instead of interpolating them', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db);
    assert.throws(
      () => upsertBySlug(db, 'not_a_table', 'x', { name_en: 'x' }),
      /Unknown table/,
    );
    assert.throws(
      () => upsertBySlug(db, 'categories', 'x', { not_a_column: 'x' }),
      /Unknown column/,
    );
    assert.throws(
      () => upsertBySlug(db, 'categories; DROP TABLE users', 'x', { name_en: 'x' }),
      /Invalid SQL table name/,
    );
    assert.throws(
      () => upsertBySlug(db, 'categories', 'x', { 'name_en = 1; --': 'x' }),
      /Invalid SQL column name/,
    );
  } finally {
    db.close();
  }
});

/* -------------------------------------------------------------------------- */
/* 3. Idempotency: identical counts after a second run                        */
/* -------------------------------------------------------------------------- */

test('running the seed harness twice yields identical row counts for every seeded table', () => {
  const tmp = makeTempDir();
  try {
    const first = runSeed({ dbPath: tmp.dbPath });
    assert.equal(first.dryRun, false);
    assert.ok(first.totals.inserted > 0);
    assert.equal(first.totals.updated, 0);
    assert.equal(first.totals.unchanged, 0);

    const countsAfterFirst = tableCounts(tmp.dbPath, SEEDED_TABLES);
    const migrationsAfterFirst = tableCounts(tmp.dbPath, ['schema_migrations']);
    for (const table of SEEDED_TABLES) {
      assert.ok(countsAfterFirst[table] > 0, `${table} has seeded rows`);
    }

    // Capture ids too so a second run must not replace rows.
    const db1 = openReadOnly(tmp.dbPath);
    let idsAfterFirst;
    let translationsAfterFirst;
    try {
      idsAfterFirst = db1
        .prepare('SELECT id, slug, code FROM countries ORDER BY id')
        .all()
        .map((row) => ({ id: Number(row.id), slug: String(row.slug), code: String(row.code) }));
      translationsAfterFirst = db1
        .prepare(
          'SELECT recipe_id, locale, name, status, reviewed_by, reviewed_at FROM recipe_translations ORDER BY recipe_id, locale',
        )
        .all()
        .map((row) => ({ ...row }));
    } finally {
      db1.close();
    }

    const second = runSeed({ dbPath: tmp.dbPath });
    assert.deepEqual(second.migrations.applied, []);
    assert.equal(second.migrations.skipped.length, 8);
    assert.equal(second.totals.inserted, 0, 'second run inserts nothing');
    assert.equal(second.totals.updated, 0, 'second run updates nothing');
    assert.equal(second.totals.unchanged, first.totals.total);

    const countsAfterSecond = tableCounts(tmp.dbPath, SEEDED_TABLES);
    assert.deepEqual(countsAfterSecond, countsAfterFirst);
    assert.deepEqual(
      tableCounts(tmp.dbPath, ['schema_migrations']),
      migrationsAfterFirst,
    );

    for (const entity of second.entities) {
      assert.equal(entity.inserted, 0);
      assert.equal(entity.updated, 0);
      assert.equal(entity.unchanged, entity.total);
    }

    const db2 = openReadOnly(tmp.dbPath);
    try {
      const idsAfterSecond = db2
        .prepare('SELECT id, slug, code FROM countries ORDER BY id')
        .all()
        .map((row) => ({ id: Number(row.id), slug: String(row.slug), code: String(row.code) }));
      assert.deepEqual(idsAfterSecond, idsAfterFirst, 'row ids must be stable');

      const translationsAfterSecond = db2
        .prepare(
          'SELECT recipe_id, locale, name, status, reviewed_by, reviewed_at FROM recipe_translations ORDER BY recipe_id, locale',
        )
        .all()
        .map((row) => ({ ...row }));
      assert.deepEqual(translationsAfterSecond, translationsAfterFirst);
    } finally {
      db2.close();
    }

    // And a third run through the CLI stays stable as well.
    const cli = runSeedCli(['--db', tmp.dbPath]);
    assert.equal(cli.status, 0, cli.stderr);
    const report = JSON.parse(cli.stdout);
    assert.equal(report.totals.inserted, 0);
    assert.equal(report.totals.updated, 0);
    assert.deepEqual(tableCounts(tmp.dbPath, SEEDED_TABLES), countsAfterFirst);
  } finally {
    tmp.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* 4. Dry run                                                                 */
/* -------------------------------------------------------------------------- */

test('dry-run reports inserted/updated counts per entity without committing rows', () => {
  const tmp = makeTempDir();
  try {
    const dry = runSeed({ dbPath: tmp.dbPath, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.migrations.applied.length, 8);
    assert.ok(dry.totals.inserted > 0);
    assert.ok(dry.entities.length === SEEDED_TABLES.length);
    for (const entity of dry.entities) {
      assert.equal(typeof entity.inserted, 'number');
      assert.equal(typeof entity.updated, 'number');
      assert.equal(typeof entity.unchanged, 'number');
      assert.equal(entity.total, entity.inserted + entity.updated + entity.unchanged);
    }

    // Schema exists but no seeded rows were committed.
    const tablesPresent = new Set(schemaTables(tmp.dbPath));
    for (const table of COOKELLA_TABLES) {
      assert.equal(tablesPresent.has(table), true, `missing schema table: ${table}`);
    }
    const zeroCounts = tableCounts(tmp.dbPath, SEEDED_TABLES);
    for (const table of SEEDED_TABLES) {
      assert.equal(zeroCounts[table], 0, `${table} must stay empty after dry-run`);
    }

    // Seed for real, then dry-run again: everything is reported unchanged.
    const real = runSeed({ dbPath: tmp.dbPath });
    assert.equal(real.totals.inserted, dry.totals.inserted);
    const seededCounts = tableCounts(tmp.dbPath, SEEDED_TABLES);

    const secondDry = runSeed({ dbPath: tmp.dbPath, dryRun: true });
    assert.equal(secondDry.dryRun, true);
    assert.equal(secondDry.totals.inserted, 0);
    assert.equal(secondDry.totals.updated, 0);
    assert.equal(secondDry.totals.unchanged, real.totals.total);
    assert.deepEqual(tableCounts(tmp.dbPath, SEEDED_TABLES), seededCounts);

    // CLI dry-run prints JSON and leaves the database untouched.
    const cli = runSeedCli(['--db', tmp.dbPath, '--dry-run']);
    assert.equal(cli.status, 0, cli.stderr);
    const report = JSON.parse(cli.stdout);
    assert.equal(report.dryRun, true);
    assert.equal(report.totals.inserted, 0);
    assert.equal(report.totals.unchanged, real.totals.total);
    assert.deepEqual(tableCounts(tmp.dbPath, SEEDED_TABLES), seededCounts);
  } finally {
    tmp.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* 5. CLI argument handling                                                   */
/* -------------------------------------------------------------------------- */

test('seed CLI parses --db and --dry-run and rejects malformed arguments', () => {
  const tmp = makeTempDir();
  try {
    assert.deepEqual(parseSeedArgs([]), { dryRun: false });
    assert.deepEqual(parseSeedArgs(['--db', 'x.db', '--dry-run']), {
      dbPath: 'x.db',
      dryRun: true,
    });
    assert.deepEqual(parseSeedArgs(['--db=y.db']), { dbPath: 'y.db', dryRun: false });
    assert.throws(() => parseSeedArgs(['--db']), /Missing value/);
    assert.throws(() => parseSeedArgs(['--db', '--dry-run']), /Missing value/);
    assert.throws(() => parseSeedArgs(['--nope']), /Unknown argument/);

    const bad = runSeedCli(['--unknown']);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /Unknown argument/);

    const missing = runSeedCli(['--db']);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /Missing value/);

    // The documented default path is data/cookella.db under the project root.
    assert.equal(DEFAULT_DB_PATH, path.join(REPO_ROOT, 'data', 'cookella.db'));
    assert.equal(existsSync(path.join(tmp.root, 'nested')), false);
    assert.equal(existsSync(tmp.dbPath), false);
  } finally {
    tmp.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* 6. Source scan: no network access                                          */
/* -------------------------------------------------------------------------- */

test('seed script performs no network access (source scan)', () => {
  const source = readFileSync(path.join(REPO_ROOT, 'scripts/seed.ts'), 'utf8');
  const forbidden = [
    ['network builtin import', /\bfrom\s+['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns)(?:\/[^'"]*)?['"]/],
    ['network builtin require', /\brequire\s*\(\s*['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns)(?:\/[^'"]*)?['"]\s*\)/],
    ['dynamic network import', /\bimport\s*\(\s*['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns)(?:\/[^'"]*)?['"]\s*\)/],
    ['dynamic import of any module', /\bimport\s*\(/],
    ['fetch call', /\bfetch\s*\(/],
    ['fetch reference', /\bfetch\b/],
    ['XMLHttpRequest', /\bXMLHttpRequest\b/],
    ['WebSocket', /\bWebSocket\b/],
    ['EventSource', /\bEventSource\b/],
    ['undici', /\bundici\b/],
    ['axios', /\baxios\b/],
    ['node-fetch', /\bnode-fetch\b/],
    ['URL scheme', /https?:\/\//i],
  ];

  for (const [label, pattern] of forbidden) {
    assert.equal(
      pattern.test(source),
      false,
      `scripts/seed.ts must not match ${label} (${pattern})`,
    );
  }

  // Static imports are limited to Node built-ins and the local migration runner.
  const specifiers = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map(
    (match) => match[1],
  );
  assert.ok(specifiers.length > 0);
  for (const specifier of specifiers) {
    const allowed =
      specifier.startsWith('node:') || specifier === '../src/lib/db/migrator.ts';
    assert.ok(allowed, `scripts/seed.ts imports disallowed module ${specifier}`);
  }
});

/* -------------------------------------------------------------------------- */
/* 7. Package wiring                                                          */
/* -------------------------------------------------------------------------- */

test('package.json wires npm run seed to scripts/seed.ts', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.seed, 'node scripts/node-run.mjs scripts/seed.ts');
});

/* -------------------------------------------------------------------------- */
/* 8. Direct API                                                                */
/* -------------------------------------------------------------------------- */

test('applySeed can be called directly inside an existing transaction and exposes stable demo hashes', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db);

    db.exec('BEGIN IMMEDIATE');
    const summary = applySeed(db);
    db.exec('COMMIT');

    assert.equal(summary.entities.length, SEEDED_TABLES.length);
    assert.equal(summary.totals.updated, 0);
    assert.equal(summary.totals.unchanged, 0);
    assert.ok(summary.totals.inserted > 100);

    const second = applySeed(db);
    assert.equal(second.totals.inserted, 0);
    assert.equal(second.totals.updated, 0);
    assert.equal(second.totals.unchanged, summary.totals.total);

    // Hashes shipped with the seed really do verify the documented passwords.
    assert.equal(verifyPasswordSync(DEMO_PASSWORD, DEMO_PASSWORD_HASH), true);
    assert.equal(verifyPasswordSync(ADMIN_PASSWORD, ADMIN_PASSWORD_HASH), true);
    assert.equal(verifyPasswordSync(ADMIN_PASSWORD, DEMO_PASSWORD_HASH), false);

    const stored = db
      .prepare("SELECT password_hash FROM users WHERE email = 'admin@cookella.example'")
      .get();
    assert.equal(stored.password_hash, ADMIN_PASSWORD_HASH);
  } finally {
    db.close();
  }
});
