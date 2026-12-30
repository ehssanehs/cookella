/**
 * Acceptance tests for the versioned SQL migrations in src/db/migrations/.
 *
 * Covers:
 *  - a fresh temporary database migrated with the real migration files has
 *    exactly the expected set of tables;
 *  - foreign-key relationships resolve across three related tables, and
 *    orphan rows / cascading deletes behave as declared;
 *  - every migration file is plain SQL: no embedded application logic;
 *  - re-running the migrator on an already-migrated database is a no-op and
 *    leaves sqlite_master byte-for-byte equivalent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  COOKELLA_TABLES,
  MIGRATION_FILES,
  MIGRATOR_BOOKKEEPING_TABLE,
} from '../src/db/schema.ts';
import {
  DEFAULT_MIGRATIONS_DIR,
  listMigrationFiles,
  migrateDatabaseFile,
  runMigrations,
} from '../src/lib/db/migrator.ts';

const SCHEMA_DIR = fileURLToPath(new URL('../src/db/', import.meta.url));
const MIGRATIONS_DIR = path.join(SCHEMA_DIR, 'migrations');

/** Creates a temporary directory and returns a cleanup helper. */
function makeTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cookella-schema-'));
  return {
    dir,
    dbPath: path.join(dir, 'cookella.sqlite'),
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function openWithForeignKeys(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

function tableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => String(row.name));
}

function schemaDump(db) {
  return db
    .prepare(
      `SELECT type, name, tbl_name, sql
         FROM sqlite_master
        ORDER BY type ASC, name ASC`,
    )
    .all()
    .map((row) => ({
      type: String(row.type),
      name: String(row.name),
      table: String(row.tbl_name),
      sql: row.sql === null ? null : String(row.sql),
    }));
}

/**
 * Removes SQL comments and string literals so keyword scans only see actual
 * SQL tokens. Handles doubled single-quote escapes.
 */
function stripCommentsAndStrings(sql) {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < n && sql[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function splitStatements(sql) {
  return stripCommentsAndStrings(sql)
    .split(';')
    .map((statement) => statement.trim().replace(/\s+/g, ' '))
    .filter((statement) => statement.length > 0);
}

/* -------------------------------------------------------------------------- */
/* 1. Table inventory                                                         */
/* -------------------------------------------------------------------------- */

test('a fresh temporary database migrated from src/db/migrations has exactly the expected tables', () => {
  const tmp = makeTempDir();
  try {
    const result = migrateDatabaseFile(tmp.dbPath, { migrationsDir: MIGRATIONS_DIR });

    assert.deepEqual(
      result.applied.map((row) => row.filename),
      [...MIGRATION_FILES],
      'all eight migrations apply in order',
    );
    assert.equal(result.skipped.length, 0);

    const db = openWithForeignKeys(tmp.dbPath);
    try {
      const actual = tableNames(db);
      const expected = [MIGRATOR_BOOKKEEPING_TABLE, ...COOKELLA_TABLES].sort();

      assert.deepEqual(actual, expected);
      assert.equal(new Set(actual).size, actual.length, 'table names are unique');

      // The schema_migrations bookkeeping table is the only extra table.
      const nonBookkeeping = actual.filter((name) => name !== MIGRATOR_BOOKKEEPING_TABLE);
      assert.deepEqual(nonBookkeeping, [...COOKELLA_TABLES].sort());

      // Every expected table is a real CREATE TABLE with at least one column.
      for (const name of COOKELLA_TABLES) {
        const columns = db.prepare(`PRAGMA table_info(${name})`).all();
        assert.ok(columns.length > 0, `${name} has columns`);
      }

      // All eight versions are recorded.
      const recorded = db
        .prepare('SELECT filename FROM schema_migrations ORDER BY rowid ASC')
        .all()
        .map((row) => String(row.filename));
      assert.deepEqual(recorded, [...MIGRATION_FILES]);
    } finally {
      db.close();
    }
  } finally {
    tmp.cleanup();
  }
});

test('the migrations directory on disk matches the declared migration files', () => {
  const onDisk = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  assert.deepEqual(onDisk, [...MIGRATION_FILES]);
  assert.deepEqual(
    listMigrationFiles(MIGRATIONS_DIR).map((file) => file.filename),
    [...MIGRATION_FILES],
  );
  assert.equal(path.resolve(DEFAULT_MIGRATIONS_DIR), MIGRATIONS_DIR);
});

/* -------------------------------------------------------------------------- */
/* 2. Foreign keys across three related tables                                */
/* -------------------------------------------------------------------------- */

test('foreign-key relationships resolve by inserting and joining rows across three related tables', () => {
  const tmp = makeTempDir();
  try {
    migrateDatabaseFile(tmp.dbPath, { migrationsDir: MIGRATIONS_DIR });
    const db = openWithForeignKeys(tmp.dbPath);
    try {
      // Chain: users -> recipes -> ingredients (and recipes -> countries).
      db.prepare(
        `INSERT INTO users (id, email, password_hash, display_name, role)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(1, 'chef@cookella.test', 'hash', 'Chef', 'creator');

      db.prepare(
        `INSERT INTO countries (id, code, slug, name_en, name_fa)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(1, 'IR', 'iran', 'Iran', 'ایران');

      db.prepare(
        `INSERT INTO recipes (id, slug, author_id, country_id, name_en, name_fa, servings)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(10, 'ghormeh-sabzi', 1, 1, 'Ghormeh Sabzi', 'قورمه سبزی', 4);

      db.prepare(
        `INSERT INTO ingredients (id, recipe_id, position, name_en, name_fa, quantity, unit, density_g_per_ml)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(100, 10, 1, 'Fresh parsley', 'جعفری تازه', 200, 'g', 0.25);

      db.prepare(
        `INSERT INTO steps (id, recipe_id, position, instruction_en, instruction_fa, duration_minutes)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(200, 10, 1, 'Chop the herbs.', 'سبزی‌ها را خرد کنید.', 10);

      // Three-table join through declared foreign keys.
      const joined = db
        .prepare(
          `SELECT r.name_en AS recipe, u.display_name AS author, c.name_fa AS country,
                  i.name_en AS ingredient, i.quantity AS quantity, s.instruction_en AS instruction
             FROM ingredients i
             JOIN recipes r ON r.id = i.recipe_id
             JOIN users u ON u.id = r.author_id
             JOIN countries c ON c.id = r.country_id
             JOIN steps s ON s.recipe_id = r.id AND s.position = i.position
            WHERE i.id = ?`,
        )
        .get(100);
      assert.deepEqual(
        joined === undefined
          ? undefined
          : {
              recipe: String(joined.recipe),
              author: String(joined.author),
              country: String(joined.country),
              ingredient: String(joined.ingredient),
              quantity: Number(joined.quantity),
              instruction: String(joined.instruction),
            },
        {
          recipe: 'Ghormeh Sabzi',
          author: 'Chef',
          country: 'ایران',
          ingredient: 'Fresh parsley',
          quantity: 200,
          instruction: 'Chop the herbs.',
        },
      );

      // Foreign keys are enforced: orphan children are rejected.
      assert.throws(
        () =>
          db
            .prepare(
              `INSERT INTO ingredients (recipe_id, position, name_en, name_fa, quantity, unit)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(9999, 1, 'Orphan', 'یتیم', 1, 'g'),
        /FOREIGN KEY constraint failed/,
      );
      assert.throws(
        () =>
          db
            .prepare(
              `INSERT INTO recipes (slug, author_id, name_en, name_fa)
               VALUES (?, ?, ?, ?)`,
            )
            .run('orphan-recipe', 4242, 'Orphan', 'یتیم'),
        /FOREIGN KEY constraint failed/,
      );

      // Cascade: deleting the recipe removes its ingredients and steps.
      db.prepare('DELETE FROM recipes WHERE id = ?').run(10);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM ingredients WHERE recipe_id = ?').get(10).n,
        0,
      );
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM steps WHERE recipe_id = ?').get(10).n,
        0,
      );
      // The user and country survive; they are referenced with ON DELETE SET NULL
      // on other rows but were not deleted as part of the cascade.
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM countries').get().n, 1);
    } finally {
      db.close();
    }
  } finally {
    tmp.cleanup();
  }
});

test('ratings link users and recipes with independent food and tutorial scores', () => {
  const tmp = makeTempDir();
  try {
    migrateDatabaseFile(tmp.dbPath, { migrationsDir: MIGRATIONS_DIR });
    const db = openWithForeignKeys(tmp.dbPath);
    try {
      db.prepare(
        `INSERT INTO users (id, email, password_hash, display_name) VALUES (1, 'a@b.test', 'h', 'A')`,
      ).run();
      db.prepare(
        `INSERT INTO recipes (id, slug, name_en, name_fa) VALUES (1, 'r', 'R', 'آر')`,
      ).run();

      // Only one dimension may be set per row; both nullable would fail the CHECK.
      assert.throws(
        () =>
          db
            .prepare('INSERT INTO ratings (recipe_id, user_id) VALUES (1, 1)')
            .run(),
        /CHECK constraint failed/,
      );
      // One rating per user and recipe.
      db.prepare(
        'INSERT INTO ratings (recipe_id, user_id, food_rating, tutorial_rating) VALUES (1, 1, 5, NULL)',
      ).run();
      assert.throws(
        () =>
          db
            .prepare(
              'INSERT INTO ratings (recipe_id, user_id, food_rating, tutorial_rating) VALUES (1, 1, 2, 3)',
            )
            .run(),
        /UNIQUE constraint failed/,
      );

      const row = db
        .prepare(
          `SELECT u.display_name AS name, r.slug AS slug, rt.food_rating AS food, rt.tutorial_rating AS tutorial
             FROM ratings rt
             JOIN users u ON u.id = rt.user_id
             JOIN recipes r ON r.id = rt.recipe_id`,
        )
        .get();
      assert.deepEqual(
        { name: String(row.name), slug: String(row.slug), food: Number(row.food), tutorial: row.tutorial },
        { name: 'A', slug: 'r', food: 5, tutorial: null },
      );
    } finally {
      db.close();
    }
  } finally {
    tmp.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* 3. Plain SQL source scan                                                   */
/* -------------------------------------------------------------------------- */

test('all migration files are plain SQL with no embedded application logic', () => {
  const files = listMigrationFiles(MIGRATIONS_DIR);
  assert.equal(files.length, 8);

  const allowedStatement = /^CREATE (UNIQUE )?(TABLE|INDEX|VIEW) [A-Za-z_][A-Za-z0-9_]*\b/;
  // Tokens that would indicate JavaScript/TypeScript or procedural logic.
  const forbiddenTokens =
    /\b(function|const|let|var|import|export|require|process|console|return|async|await|class|new|this|module|exports|eval|while|for|if|else|switch|throw|try|catch)\b|=>|`|\$\{/;

  for (const file of files) {
    const raw = readFileSync(file.path, 'utf8');
    assert.ok(raw.trim().length > 0, `${file.filename} is not empty`);

    const statements = splitStatements(raw);
    assert.ok(statements.length > 0, `${file.filename} contains statements`);

    for (const statement of statements) {
      assert.match(
        statement,
        allowedStatement,
        `${file.filename}: statement is not a plain DDL statement: ${statement.slice(0, 80)}`,
      );
      assert.doesNotMatch(
        statement,
        forbiddenTokens,
        `${file.filename}: non-SQL token found in: ${statement.slice(0, 120)}`,
      );
    }

    // No procedural SQL blocks or transaction control inside migration files;
    // the runner owns the transaction boundary.
    const normalised = stripCommentsAndStrings(raw).replace(/\s+/g, ' ').toUpperCase();
    assert.doesNotMatch(normalised, /\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|PRAGMA)\b/);
    assert.doesNotMatch(normalised, /\bCREATE TRIGGER\b/);
  }
});

test('deferred video scope has no schema footprint and bilingual columns exist', () => {
  let persianColumns = 0;
  for (const file of listMigrationFiles(MIGRATIONS_DIR)) {
    const raw = readFileSync(file.path, 'utf8');
    assert.doesNotMatch(raw, /\bvideo\b/i, `${file.filename} must not mention video`);
    persianColumns += (raw.match(/_fa\b/g) ?? []).length;
  }
  // Content-bearing tables (recipes, ingredients, steps, taxonomy, plans,
  // CMS) store Persian alongside English.
  assert.ok(persianColumns >= 20, `expected bilingual columns, found ${persianColumns}`);
});

/* -------------------------------------------------------------------------- */
/* 4. Idempotent re-run with no schema change                                 */
/* -------------------------------------------------------------------------- */

test('re-running the migrator on an already-migrated database is a no-op with an identical schema dump', () => {
  const tmp = makeTempDir();
  try {
    const first = migrateDatabaseFile(tmp.dbPath, { migrationsDir: MIGRATIONS_DIR });
    assert.equal(first.applied.length, 8);

    const db = openWithForeignKeys(tmp.dbPath);
    let dumpBefore;
    let recordedBefore;
    let rowCountBefore;
    try {
      dumpBefore = schemaDump(db);
      recordedBefore = db
        .prepare('SELECT version, filename, checksum, applied_at FROM schema_migrations ORDER BY version')
        .all();
      rowCountBefore = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n;
    } finally {
      db.close();
    }

    // Second full run through the same migrator helper.
    const second = migrateDatabaseFile(tmp.dbPath, { migrationsDir: MIGRATIONS_DIR });
    assert.deepEqual(second.applied, []);
    assert.deepEqual(second.skipped, first.applied.map((row) => row.version));
    assert.equal(second.all.length, 8);

    // Third run through a long-lived connection (the app's runtime path).
    const db2 = openWithForeignKeys(tmp.dbPath);
    try {
      const third = runMigrations(db2, { migrationsDir: MIGRATIONS_DIR });
      assert.deepEqual(third.applied, []);
      assert.equal(third.skipped.length, 8);

      const dumpAfter = schemaDump(db2);
      assert.deepEqual(dumpAfter, dumpBefore, 'sqlite_master is unchanged');

      const recordedAfter = db2
        .prepare('SELECT version, filename, checksum, applied_at FROM schema_migrations ORDER BY version')
        .all();
      assert.deepEqual(recordedAfter, recordedBefore);
      assert.equal(
        db2.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n,
        rowCountBefore,
      );

      // No duplicate named objects were created either.
      const namedObjects = db2
        .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE sql IS NOT NULL")
        .get().n;
      assert.equal(namedObjects, dumpBefore.filter((row) => row.sql !== null).length);
    } finally {
      db2.close();
    }
  } finally {
    tmp.cleanup();
  }
});
