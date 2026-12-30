import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  CREATE_MIGRATIONS_TABLE_SQL,
  DEFAULT_MIGRATIONS_DIR,
  MIGRATIONS_TABLE,
  MigrationChecksumMismatchError,
  MigrationDirectoryNotFoundError,
  MigrationError,
  MigrationExecutionError,
  MigrationFileMissingError,
  MigrationInvalidFilenameError,
  MigrationOutOfOrderError,
  computeChecksum,
  ensureMigrationsTable,
  getAppliedMigrations,
  isMigrationError,
  listMigrationFiles,
  migrateDatabaseFile,
  runMigrations,
} from '../src/lib/db/migrator.ts';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

function makeWorkspace() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-migrator-'));
  const migrationsDir = path.join(root, 'migrations');
  mkdirSync(migrationsDir, { recursive: true });
  return {
    root,
    migrationsDir,
    dbPath: path.join(root, 'test.db'),
    write(name, sql) {
      writeFileSync(path.join(migrationsDir, name), sql, 'utf8');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function openDb(dbPath) {
  return new DatabaseSync(dbPath);
}

function tableExists(db, name) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row !== undefined;
}

function readVersionRows(db) {
  return db
    .prepare(`SELECT version, filename, checksum, applied_at FROM ${MIGRATIONS_TABLE}`)
    .all()
    .map((row) => ({
      version: String(row.version),
      filename: String(row.filename),
      checksum: String(row.checksum),
      appliedAt: String(row.applied_at),
    }));
}

function fixedClock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));
}

/* -------------------------------------------------------------------------- */
/* Idempotency                                                                */
/* -------------------------------------------------------------------------- */

test('migrating a fresh temporary database twice records the same versions and row count', () => {
  const ws = makeWorkspace();
  try {
    ws.write(
      '001_create_notes.sql',
      `CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
       INSERT INTO notes (id, body) VALUES (1, 'first');`,
    );
    ws.write(
      '002_add_note_tags.sql',
      `CREATE TABLE note_tags (note_id INTEGER NOT NULL, tag TEXT NOT NULL);
       INSERT INTO note_tags (note_id, tag) VALUES (1, 'welcome');`,
    );

    const db = openDb(ws.dbPath);
    try {
      const first = runMigrations(db, { migrationsDir: ws.migrationsDir, now: fixedClock() });
      assert.deepEqual(
        first.applied.map((row) => row.version),
        ['001_create_notes', '002_add_note_tags'],
      );
      assert.deepEqual(first.skipped, []);

      const countAfterFirst = db
        .prepare(`SELECT COUNT(*) AS n FROM ${MIGRATIONS_TABLE}`)
        .get().n;
      const versionsAfterFirst = readVersionRows(db)
        .map((row) => row.version)
        .sort();
      assert.equal(countAfterFirst, 2);
      assert.deepEqual(versionsAfterFirst, ['001_create_notes', '002_add_note_tags']);

      // Second run on the same database: nothing applied, nothing changed.
      const second = runMigrations(db, { migrationsDir: ws.migrationsDir, now: fixedClock() });
      assert.deepEqual(second.applied, []);
      assert.deepEqual(second.skipped, ['001_create_notes', '002_add_note_tags']);

      const countAfterSecond = db
        .prepare(`SELECT COUNT(*) AS n FROM ${MIGRATIONS_TABLE}`)
        .get().n;
      const versionsAfterSecond = readVersionRows(db)
        .map((row) => row.version)
        .sort();
      assert.equal(countAfterSecond, countAfterFirst);
      assert.deepEqual(versionsAfterSecond, versionsAfterFirst);
      assert.equal(second.all.length, first.all.length);

      // The migration SQL was not executed a second time.
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM note_tags').get().n, 1);
    } finally {
      db.close();
    }

    // A brand new database file migrated twice also converges to the same state.
    const freshDb = new DatabaseSync(':memory:');
    try {
      runMigrations(freshDb, { migrationsDir: ws.migrationsDir });
      const snapshotOne = readVersionRows(freshDb).map((row) => row.version);
      runMigrations(freshDb, { migrationsDir: ws.migrationsDir });
      const snapshotTwo = readVersionRows(freshDb).map((row) => row.version);
      assert.deepEqual(snapshotTwo, snapshotOne);
    } finally {
      freshDb.close();
    }
  } finally {
    ws.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Checksum integrity                                                         */
/* -------------------------------------------------------------------------- */

test('editing an already-applied migration throws MigrationChecksumMismatchError and stops the run', () => {
  const ws = makeWorkspace();
  try {
    ws.write('001_init.sql', 'CREATE TABLE widgets (id INTEGER PRIMARY KEY);');
    ws.write('002_more.sql', 'CREATE TABLE gadgets (id INTEGER PRIMARY KEY);');

    const db = openDb(ws.dbPath);
    try {
      runMigrations(db, { migrationsDir: ws.migrationsDir });
      const original = readVersionRows(db);

      // Append a harmless comment: the content (and therefore checksum) changed.
      const appliedPath = path.join(ws.migrationsDir, '001_init.sql');
      const originalSql = readFileSync(appliedPath, 'utf8');
      writeFileSync(appliedPath, `${originalSql}\n-- edited after apply\n`, 'utf8');
      const editedBytes = readFileSync(appliedPath);
      assert.notEqual(computeChecksum(editedBytes), original[0].checksum);

      // Add a pending migration: the run must stop before applying it.
      ws.write('003_later.sql', 'CREATE TABLE later (id INTEGER PRIMARY KEY);');

      let caught;
      try {
        runMigrations(db, { migrationsDir: ws.migrationsDir });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof MigrationChecksumMismatchError);
      assert.ok(caught instanceof MigrationError);
      assert.ok(isMigrationError(caught));
      assert.equal(caught.code, 'MIGRATION_CHECKSUM_MISMATCH');
      assert.equal(caught.name, 'MigrationChecksumMismatchError');
      assert.equal(caught.version, '001_init');
      assert.equal(caught.filename, '001_init.sql');
      assert.equal(caught.expectedChecksum, original[0].checksum);
      assert.equal(caught.actualChecksum, computeChecksum(editedBytes));
      assert.match(caught.message, /001_init\.sql/);

      // Bookkeeping is unchanged and the pending migration was not applied.
      assert.deepEqual(readVersionRows(db), original);
      assert.equal(tableExists(db, 'later'), false);

      // Restoring the original content makes the runner work again.
      writeFileSync(appliedPath, originalSql, 'utf8');
      const repaired = runMigrations(db, { migrationsDir: ws.migrationsDir });
      assert.deepEqual(repaired.applied.map((row) => row.version), ['003_later']);
    } finally {
      db.close();
    }
  } finally {
    ws.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Ordering                                                                   */
/* -------------------------------------------------------------------------- */

test('migrations are applied in ascending filename order as recorded in schema_migrations', () => {
  const ws = makeWorkspace();
  try {
    // Deliberately create files out of order on disk.
    ws.write(
      '003_third.sql',
      `INSERT INTO order_log (step) VALUES ('003_third');`,
    );
    ws.write(
      '001_first.sql',
      `CREATE TABLE order_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, step TEXT NOT NULL);
       INSERT INTO order_log (step) VALUES ('001_first');`,
    );
    ws.write(
      '002_second.sql',
      `INSERT INTO order_log (step) VALUES ('002_second');`,
    );

    const db = openDb(ws.dbPath);
    try {
      const result = runMigrations(db, { migrationsDir: ws.migrationsDir, now: fixedClock() });
      assert.deepEqual(
        result.applied.map((row) => row.version),
        ['001_first', '002_second', '003_third'],
      );

      // Insertion order in schema_migrations (rowid) matches filename order.
      const rowidOrder = db
        .prepare(`SELECT version FROM ${MIGRATIONS_TABLE} ORDER BY rowid ASC`)
        .all()
        .map((row) => String(row.version));
      assert.deepEqual(rowidOrder, ['001_first', '002_second', '003_third']);

      // Lexical ordering agrees as well.
      const lexicalOrder = db
        .prepare(`SELECT version FROM ${MIGRATIONS_TABLE} ORDER BY version ASC`)
        .all()
        .map((row) => String(row.version));
      assert.deepEqual(lexicalOrder, ['001_first', '002_second', '003_third']);

      // The SQL side effects happened in that same order.
      const executed = db
        .prepare('SELECT step FROM order_log ORDER BY seq ASC')
        .all()
        .map((row) => String(row.step));
      assert.deepEqual(executed, ['001_first', '002_second', '003_third']);

      // Timestamps are monotonically non-decreasing in insertion order.
      const timestamps = readVersionRows(db).map((row) => row.appliedAt);
      assert.deepEqual(timestamps, [...timestamps].sort());
    } finally {
      db.close();
    }
  } finally {
    ws.cleanup();
  }
});

test('a late migration that sorts before an applied version is refused as out of order', () => {
  const ws = makeWorkspace();
  try {
    ws.write('001_init.sql', 'CREATE TABLE a (id INTEGER PRIMARY KEY);');
    ws.write('002_second.sql', 'CREATE TABLE b (id INTEGER PRIMARY KEY);');

    const db = openDb(ws.dbPath);
    try {
      runMigrations(db, { migrationsDir: ws.migrationsDir });
      const before = readVersionRows(db);

      ws.write('000_late.sql', 'CREATE TABLE late (id INTEGER PRIMARY KEY);');
      assert.throws(
        () => runMigrations(db, { migrationsDir: ws.migrationsDir }),
        (error) => {
          assert.ok(error instanceof MigrationOutOfOrderError);
          assert.equal(error.code, 'MIGRATION_OUT_OF_ORDER');
          assert.equal(error.version, '000_late');
          assert.equal(error.filename, '000_late.sql');
          assert.equal(error.lastAppliedVersion, '002_second');
          return true;
        },
      );

      assert.deepEqual(readVersionRows(db), before);
      assert.equal(tableExists(db, 'late'), false);
    } finally {
      db.close();
    }
  } finally {
    ws.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Failure rollback                                                           */
/* -------------------------------------------------------------------------- */

test('a failing migration leaves no partial version record and rolls back its statements', () => {
  const ws = makeWorkspace();
  try {
    ws.write(
      '001_good.sql',
      `CREATE TABLE good (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
       INSERT INTO good (id, label) VALUES (1, 'kept');`,
    );
    const brokenSql = `
      CREATE TABLE partial_table (id INTEGER PRIMARY KEY);
      INSERT INTO partial_table (id) VALUES (42);
      CREATE TABLE broken (id INTEGER PRIMARY KEY, ;
    `;
    ws.write('002_broken.sql', brokenSql);

    const db = openDb(ws.dbPath);
    try {
      let caught;
      try {
        runMigrations(db, { migrationsDir: ws.migrationsDir });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof MigrationExecutionError);
      assert.equal(caught.code, 'MIGRATION_EXECUTION_FAILED');
      assert.equal(caught.version, '002_broken');
      assert.equal(caught.filename, '002_broken.sql');
      assert.match(caught.message, /002_broken\.sql/);
      assert.ok(caught.cause instanceof Error);

      // Only the successful migration is recorded; nothing for the broken one.
      assert.deepEqual(
        readVersionRows(db).map((row) => row.version),
        ['001_good'],
      );
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM good').get().n, 1);

      // Statements executed before the error were rolled back.
      assert.equal(tableExists(db, 'partial_table'), false);
      assert.equal(tableExists(db, 'broken'), false);

      // Fixing the migration lets a subsequent run apply it cleanly.
      ws.write(
        '002_broken.sql',
        `CREATE TABLE partial_table (id INTEGER PRIMARY KEY);
         INSERT INTO partial_table (id) VALUES (42);`,
      );
      const retry = runMigrations(db, { migrationsDir: ws.migrationsDir });
      assert.deepEqual(retry.applied.map((row) => row.version), ['002_broken']);
      assert.equal(tableExists(db, 'partial_table'), true);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM partial_table').get().n, 1);
      assert.deepEqual(
        readVersionRows(db).map((row) => row.version),
        ['001_good', '002_broken'],
      );
    } finally {
      db.close();
    }
  } finally {
    ws.cleanup();
  }
});

test('a failing first migration leaves schema_migrations empty', () => {
  const ws = makeWorkspace();
  try {
    ws.write(
      '001_broken.sql',
      `CREATE TABLE orphan (id INTEGER PRIMARY KEY);
       INSERT INTO nonexistent_table (id) VALUES (1);`,
    );

    const db = openDb(ws.dbPath);
    try {
      assert.throws(
        () => runMigrations(db, { migrationsDir: ws.migrationsDir }),
        (error) =>
          error instanceof MigrationExecutionError &&
          error.code === 'MIGRATION_EXECUTION_FAILED' &&
          error.version === '001_broken',
      );
      assert.equal(readVersionRows(db).length, 0);
      assert.equal(tableExists(db, 'orphan'), false);
    } finally {
      db.close();
    }
  } finally {
    ws.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* File discovery and helper behaviour                                        */
/* -------------------------------------------------------------------------- */

test('listMigrationFiles returns sorted .sql files with versions and checksums only', () => {
  const ws = makeWorkspace();
  try {
    ws.write('002_b.sql', 'SELECT 2;');
    ws.write('001_a.sql', 'SELECT 1;');
    ws.write('notes.txt', 'ignored');
    ws.write('010_readme.md', 'ignored');
    mkdirSync(path.join(ws.migrationsDir, 'nested.sql'), { recursive: true });

    const files = listMigrationFiles(ws.migrationsDir);
    assert.deepEqual(files.map((file) => file.filename), ['001_a.sql', '002_b.sql']);
    assert.deepEqual(files.map((file) => file.version), ['001_a', '002_b']);
    assert.equal(files[0].checksum, computeChecksum('SELECT 1;'));
    assert.equal(files[0].sql, 'SELECT 1;');
    assert.equal(files[1].path, path.join(ws.migrationsDir, '002_b.sql'));
  } finally {
    ws.cleanup();
  }
});

test('invalid filenames and missing directories raise specific migration errors', () => {
  const ws = makeWorkspace();
  try {
    ws.write('.sql', 'SELECT 1;');
    assert.throws(
      () => listMigrationFiles(ws.migrationsDir),
      (error) =>
        error instanceof MigrationInvalidFilenameError &&
        error.code === 'MIGRATION_INVALID_FILENAME',
    );

    rmSync(path.join(ws.migrationsDir, '.sql'));
    ws.write('has space.sql', 'SELECT 1;');
    assert.throws(
      () => listMigrationFiles(ws.migrationsDir),
      (error) => error instanceof MigrationInvalidFilenameError,
    );

    assert.throws(
      () => listMigrationFiles(path.join(ws.root, 'does-not-exist')),
      (error) =>
        error instanceof MigrationDirectoryNotFoundError &&
        error.code === 'MIGRATION_DIRECTORY_NOT_FOUND',
    );
  } finally {
    ws.cleanup();
  }
});

test('an applied migration whose file disappeared is refused', () => {
  const ws = makeWorkspace();
  try {
    ws.write('001_gone.sql', 'CREATE TABLE gone (id INTEGER PRIMARY KEY);');
    const db = openDb(ws.dbPath);
    try {
      runMigrations(db, { migrationsDir: ws.migrationsDir });
      rmSync(path.join(ws.migrationsDir, '001_gone.sql'));
      assert.throws(
        () => runMigrations(db, { migrationsDir: ws.migrationsDir }),
        (error) =>
          error instanceof MigrationFileMissingError &&
          error.code === 'MIGRATION_FILE_MISSING' &&
          error.version === '001_gone',
      );
    } finally {
      db.close();
    }
  } finally {
    ws.cleanup();
  }
});

test('the bundled migrations directory exists and the runner handles it', () => {
  assert.equal(existsSync(DEFAULT_MIGRATIONS_DIR), true);
  assert.equal(typeof CREATE_MIGRATIONS_TABLE_SQL, 'string');
  assert.equal(MIGRATIONS_TABLE, 'schema_migrations');

  const db = new DatabaseSync(':memory:');
  try {
    ensureMigrationsTable(db);
    ensureMigrationsTable(db);
    const result = runMigrations(db, { migrationsDir: DEFAULT_MIGRATIONS_DIR });
    assert.equal(result.applied.length + result.skipped.length, result.all.length);
    assert.deepEqual(getAppliedMigrations(db), [...result.all]);
  } finally {
    db.close();
  }
});

test('migrateDatabaseFile creates the database file and applies migrations', () => {
  const ws = makeWorkspace();
  try {
    ws.write('001_file.sql', 'CREATE TABLE file_backed (id INTEGER PRIMARY KEY);');
    const nestedDbPath = path.join(ws.root, 'nested', 'dir', 'cookella.db');

    const first = migrateDatabaseFile(nestedDbPath, { migrationsDir: ws.migrationsDir });
    assert.deepEqual(first.applied.map((row) => row.version), ['001_file']);
    assert.equal(existsSync(nestedDbPath), true);

    const second = migrateDatabaseFile(nestedDbPath, { migrationsDir: ws.migrationsDir });
    assert.equal(second.applied.length, 0);
    assert.deepEqual(second.skipped, ['001_file']);

    const db = new DatabaseSync(nestedDbPath);
    try {
      assert.equal(tableExists(db, 'file_backed'), true);
      assert.equal(readVersionRows(db).length, 1);
    } finally {
      db.close();
    }
  } finally {
    ws.cleanup();
  }
});
