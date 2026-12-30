import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  BACKUP_FILENAME_PREFIX,
  BACKUP_FILENAME_SUFFIX,
  BackupError,
  BackupFailedError,
  BackupIntegrityError,
  BackupSourceNotFoundError,
  backupDatabase,
  backupFilename,
  checkDatabaseIntegrity,
  isBackupError,
  timestampToken,
} from '../scripts/backup.ts';
import {
  RestoreBackupCorruptError,
  RestoreBackupNotFoundError,
  RestoreError,
  RestoreFailedError,
  isRestoreError,
  restoreDatabase,
} from '../scripts/restore.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

const ORIGINAL_ROWS = [
  {
    id: 1,
    title: 'Ghormeh Sabzi',
    note: 'Persian herb stew — غوره',
    amount: 2.5,
    payload: Buffer.from([0x00, 0x01, 0xfe, 0xff]),
    flag: 1,
  },
  {
    id: 2,
    title: 'Spaghetti Carbonara',
    note: null,
    amount: 0.125,
    payload: Buffer.from('cookella'),
    flag: 0,
  },
  {
    id: 3,
    title: 'Saffron Rice',
    note: 'زعفران',
    amount: 12,
    payload: Buffer.alloc(0),
    flag: 1,
  },
];

function makeWorkspace() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-backup-'));
  const dbPath = path.join(root, 'data', 'cookella.db');
  const backupDir = path.join(root, 'backups');
  mkdirSync(path.dirname(dbPath), { recursive: true });
  return {
    root,
    dbPath,
    backupDir,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function createLiveDb(dbPath, rows = ORIGINAL_ROWS) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`
    CREATE TABLE recipes (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      note TEXT,
      amount REAL NOT NULL,
      payload BLOB NOT NULL,
      flag INTEGER NOT NULL
    )
  `);
  const insert = db.prepare(
    'INSERT INTO recipes (id, title, note, amount, payload, flag) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const row of rows) {
    insert.run(row.id, row.title, row.note, row.amount, row.payload, row.flag);
  }
  return db;
}

function readAllRows(db) {
  return db
    .prepare('SELECT id, title, note, amount, payload, flag FROM recipes ORDER BY id')
    .all()
    .map((row) => ({
      id: Number(row.id),
      title: String(row.title),
      note: row.note === null ? null : String(row.note),
      amount: Number(row.amount),
      payload: Buffer.from(row.payload),
      flag: Number(row.flag),
    }));
}

function integrityOf(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare('PRAGMA integrity_check')
      .all()
      .map((row) => String(Object.values(row)[0]));
  } finally {
    db.close();
  }
}

function assertTypedRestoreError(fn, ErrorClass, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof RestoreError, `expected RestoreError, got ${error}`);
    assert.ok(
      error instanceof ErrorClass,
      `expected ${ErrorClass.name}, got ${error?.constructor?.name}`,
    );
    assert.equal(isRestoreError(error), true);
    assert.equal(error.code, code);
    return true;
  });
}

function assertLiveUntouched(dbPath, beforeBytes) {
  assert.ok(existsSync(dbPath), 'live database must still exist');
  assert.deepEqual(readFileSync(dbPath), beforeBytes, 'live bytes must be unchanged');
  assert.deepEqual(integrityOf(dbPath), ['ok']);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(readAllRows(db), ORIGINAL_ROWS);
  } finally {
    db.close();
  }
  const leftovers = readdirSync(path.dirname(dbPath)).filter((name) =>
    name.includes('.restore-'),
  );
  assert.deepEqual(leftovers, [], 'no staged restore temp file may be left behind');
}

const FIXED_CLOCK = new Date('2026-12-29T10:00:00.000Z');

/* -------------------------------------------------------------------------- */
/* Timestamped backup + integrity check                                       */
/* -------------------------------------------------------------------------- */

test('backup creates a timestamped file and PRAGMA integrity_check returns ok', () => {
  const ws = makeWorkspace();
  try {
    const db = createLiveDb(ws.dbPath);
    db.close();

    const result = backupDatabase({
      dbPath: ws.dbPath,
      backupDir: ws.backupDir,
      now: () => FIXED_CLOCK,
    });

    assert.equal(result.filename, 'cookella-2026-12-29T10-00-00-000Z.db');
    assert.equal(result.createdAt, '2026-12-29T10:00:00.000Z');
    assert.equal(result.backupPath, path.join(ws.backupDir, result.filename));
    assert.equal(result.integrity, 'ok');
    assert.equal(result.sourceDbPath, ws.dbPath);
    assert.ok(existsSync(result.backupPath));
    assert.ok(statSync(result.backupPath).size > 0);
    assert.equal(result.sizeBytes, statSync(result.backupPath).size);

    // Filename shape: prefix + filesystem-safe ISO timestamp + .db.
    assert.match(
      result.filename,
      /^cookella-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/,
    );
    assert.equal(result.filename.includes(':'), false);
    assert.equal(result.filename.includes('.'), true);
    assert.ok(result.filename.startsWith(BACKUP_FILENAME_PREFIX));
    assert.ok(result.filename.endsWith(BACKUP_FILENAME_SUFFIX));

    // Raw SQLite check, independent of the module's own helper.
    assert.deepEqual(integrityOf(result.backupPath), ['ok']);
    assert.deepEqual(checkDatabaseIntegrity(result.backupPath), {
      ok: true,
      messages: ['ok'],
    });

    // The snapshot is self-contained: no WAL sidecar beside the backup.
    assert.equal(existsSync(`${result.backupPath}-wal`), false);
    assert.equal(existsSync(`${result.backupPath}-shm`), false);

    // And it contains the data.
    const backupDb = new DatabaseSync(result.backupPath, { readOnly: true });
    try {
      assert.deepEqual(readAllRows(backupDb), ORIGINAL_ROWS);
    } finally {
      backupDb.close();
    }
  } finally {
    ws.cleanup();
  }
});

test('timestamp helpers are pure and deterministic', () => {
  assert.equal(timestampToken(FIXED_CLOCK), '2026-12-29T10-00-00-000Z');
  assert.equal(backupFilename(FIXED_CLOCK), 'cookella-2026-12-29T10-00-00-000Z.db');
});

test('repeated backups within the same millisecond never overwrite each other', () => {
  const ws = makeWorkspace();
  try {
    const db = createLiveDb(ws.dbPath);
    db.close();

    const first = backupDatabase({
      dbPath: ws.dbPath,
      backupDir: ws.backupDir,
      now: () => FIXED_CLOCK,
    });
    const second = backupDatabase({
      dbPath: ws.dbPath,
      backupDir: ws.backupDir,
      now: () => FIXED_CLOCK,
    });
    const third = backupDatabase({
      dbPath: ws.dbPath,
      backupDir: ws.backupDir,
      now: () => FIXED_CLOCK,
    });

    assert.notEqual(first.backupPath, second.backupPath);
    assert.notEqual(second.backupPath, third.backupPath);
    assert.equal(second.filename, 'cookella-2026-12-29T10-00-00-000Z-1.db');
    assert.equal(third.filename, 'cookella-2026-12-29T10-00-00-000Z-2.db');
    for (const result of [first, second, third]) {
      assert.equal(existsSync(result.backupPath), true);
      assert.deepEqual(integrityOf(result.backupPath), ['ok']);
    }
  } finally {
    ws.cleanup();
  }
});

test('backup of a missing source database throws a typed BackupSourceNotFoundError', () => {
  const ws = makeWorkspace();
  try {
    assert.throws(
      () =>
        backupDatabase({
          dbPath: path.join(ws.root, 'does-not-exist.db'),
          backupDir: ws.backupDir,
        }),
      (error) => {
        assert.ok(error instanceof BackupError);
        assert.ok(error instanceof BackupSourceNotFoundError);
        assert.equal(isBackupError(error), true);
        assert.equal(error.code, 'BACKUP_SOURCE_NOT_FOUND');
        return true;
      },
    );
    assert.equal(existsSync(ws.backupDir), false, 'no backup dir should be created');
  } finally {
    ws.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Round trip                                                                 */
/* -------------------------------------------------------------------------- */

test('round trip: backup, mutate, restore reproduces the original rows exactly', () => {
  const ws = makeWorkspace();
  try {
    // Leave the connection open while backing up so the snapshot must
    // include rows still living in the write-ahead log.
    const live = createLiveDb(ws.dbPath);
    assert.equal(existsSync(`${ws.dbPath}-wal`), true);

    const backup = backupDatabase({
      dbPath: ws.dbPath,
      backupDir: ws.backupDir,
      now: () => FIXED_CLOCK,
    });
    assert.equal(backup.integrity, 'ok');

    // Mutate every way that matters: update, delete, insert.
    live.prepare("UPDATE recipes SET title = 'MUTATED', note = 'changed' WHERE id = 1").run();
    live.prepare('DELETE FROM recipes WHERE id = 2').run();
    live
      .prepare(
        'INSERT INTO recipes (id, title, note, amount, payload, flag) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(99, 'Added After Backup', 'new', 42.5, Buffer.from('zzz'), 1);
    live.close();

    // Confirm the live database really is in the mutated state.
    const mutated = new DatabaseSync(ws.dbPath, { readOnly: true });
    try {
      const mutatedRows = readAllRows(mutated);
      assert.equal(mutatedRows.length, 3);
      assert.equal(mutatedRows[0].title, 'MUTATED');
      assert.equal(mutatedRows[1].id, 3);
      assert.equal(mutatedRows[2].id, 99);
      assert.equal(mutatedRows.some((row) => row.id === 2), false);
    } finally {
      mutated.close();
    }

    const restored = restoreDatabase({
      backupPath: backup.backupPath,
      dbPath: ws.dbPath,
      now: () => new Date('2026-12-29T11:00:00.000Z'),
    });

    assert.equal(restored.dbPath, ws.dbPath);
    assert.equal(restored.backupPath, backup.backupPath);
    assert.equal(restored.integrity, 'ok');
    assert.equal(restored.restoredAt, '2026-12-29T11:00:00.000Z');
    assert.ok(restored.sizeBytes > 0);

    // No stale WAL/SHM/journal from the mutated database survives.
    for (const suffix of ['-wal', '-shm', '-journal']) {
      assert.equal(existsSync(`${ws.dbPath}${suffix}`), false);
    }

    // Reopen the live database: original rows byte-for-byte identical.
    assert.deepEqual(integrityOf(ws.dbPath), ['ok']);
    const reopened = new DatabaseSync(ws.dbPath, { readOnly: true });
    try {
      const rows = readAllRows(reopened);
      assert.equal(rows.length, ORIGINAL_ROWS.length);
      assert.deepEqual(rows, ORIGINAL_ROWS);
      assert.equal(rows.some((row) => row.title === 'MUTATED'), false);
      assert.equal(rows.some((row) => row.id === 99), false);
      for (let index = 0; index < ORIGINAL_ROWS.length; index += 1) {
        assert.deepEqual(rows[index], ORIGINAL_ROWS[index]);
        assert.deepEqual(rows[index].payload, ORIGINAL_ROWS[index].payload);
      }
    } finally {
      reopened.close();
    }

    // The backup file itself is untouched by the restore.
    assert.deepEqual(integrityOf(backup.backupPath), ['ok']);
  } finally {
    ws.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Failure safety                                                             */
/* -------------------------------------------------------------------------- */

test('restoring a corrupt backup fails with a typed error and leaves the live database untouched', () => {
  const ws = makeWorkspace();
  try {
    const db = createLiveDb(ws.dbPath);
    db.close();
    const beforeBytes = readFileSync(ws.dbPath);

    const goodBackup = backupDatabase({
      dbPath: ws.dbPath,
      backupDir: ws.backupDir,
      now: () => FIXED_CLOCK,
    });

    // 1. Garbage text.
    const garbagePath = path.join(ws.root, 'garbage.db');
    writeFileSync(garbagePath, 'this is definitely not a sqlite database file');
    assertTypedRestoreError(
      () => restoreDatabase({ backupPath: garbagePath, dbPath: ws.dbPath }),
      RestoreBackupCorruptError,
      'RESTORE_BACKUP_CORRUPT',
    );
    assertLiveUntouched(ws.dbPath, beforeBytes);

    // 2. Truncated real backup (valid header, missing pages).
    const truncatedPath = path.join(ws.root, 'truncated.db');
    const goodBytes = readFileSync(goodBackup.backupPath);
    writeFileSync(truncatedPath, goodBytes.subarray(0, Math.min(300, goodBytes.length - 1)));
    assertTypedRestoreError(
      () => restoreDatabase({ backupPath: truncatedPath, dbPath: ws.dbPath }),
      RestoreBackupCorruptError,
      'RESTORE_BACKUP_CORRUPT',
    );
    assertLiveUntouched(ws.dbPath, beforeBytes);

    // 3. Patched bytes in the middle of a real backup (bad page content).
    if (goodBytes.length > 4096) {
      const patchedPath = path.join(ws.root, 'patched.db');
      const patched = Buffer.from(goodBytes);
      patched.fill(0xff, 4096, Math.min(patched.length, 4096 + 1024));
      writeFileSync(patchedPath, patched);
      assert.throws(
        () => restoreDatabase({ backupPath: patchedPath, dbPath: ws.dbPath }),
        (error) => {
          assert.ok(error instanceof RestoreError);
          assert.equal(error.code, 'RESTORE_BACKUP_CORRUPT');
          return true;
        },
      );
      assertLiveUntouched(ws.dbPath, beforeBytes);
    }

    // 4. Empty file (zero bytes).
    const emptyPath = path.join(ws.root, 'empty.db');
    writeFileSync(emptyPath, Buffer.alloc(0));
    assertTypedRestoreError(
      () => restoreDatabase({ backupPath: emptyPath, dbPath: ws.dbPath }),
      RestoreBackupCorruptError,
      'RESTORE_BACKUP_CORRUPT',
    );
    assertLiveUntouched(ws.dbPath, beforeBytes);

    // 5. A directory instead of a file is treated as missing, not corrupt.
    const dirPath = path.join(ws.root, 'a-directory.db');
    mkdirSync(dirPath);
    assertTypedRestoreError(
      () => restoreDatabase({ backupPath: dirPath, dbPath: ws.dbPath }),
      RestoreBackupNotFoundError,
      'RESTORE_BACKUP_NOT_FOUND',
    );
    assertLiveUntouched(ws.dbPath, beforeBytes);

    // The good backup still restores after all those failures. (A successful
    // restore yields equivalent content, not identical SQLite header bytes,
    // because VACUUM INTO writes a fresh header.)
    const restored = restoreDatabase({ backupPath: goodBackup.backupPath, dbPath: ws.dbPath });
    assert.equal(restored.integrity, 'ok');
    assert.deepEqual(integrityOf(ws.dbPath), ['ok']);
    const afterRestore = new DatabaseSync(ws.dbPath, { readOnly: true });
    try {
      assert.deepEqual(readAllRows(afterRestore), ORIGINAL_ROWS);
    } finally {
      afterRestore.close();
    }
  } finally {
    ws.cleanup();
  }
});

test('restoring a missing backup fails with a typed error and leaves the live database untouched', () => {
  const ws = makeWorkspace();
  try {
    const db = createLiveDb(ws.dbPath);
    db.close();
    const beforeBytes = readFileSync(ws.dbPath);
    const missingPath = path.join(ws.root, 'no-such-backup.db');

    assertTypedRestoreError(
      () => restoreDatabase({ backupPath: missingPath, dbPath: ws.dbPath }),
      RestoreBackupNotFoundError,
      'RESTORE_BACKUP_NOT_FOUND',
    );
    assertLiveUntouched(ws.dbPath, beforeBytes);

    // Empty path is rejected as missing as well.
    assertTypedRestoreError(
      () => restoreDatabase({ backupPath: '   ', dbPath: ws.dbPath }),
      RestoreBackupNotFoundError,
      'RESTORE_BACKUP_NOT_FOUND',
    );
    assertLiveUntouched(ws.dbPath, beforeBytes);

    // Error taxonomy is exposed for callers.
    assert.equal(new RestoreFailedError({ dbPath: ws.dbPath, backupPath: missingPath, cause: new Error('x') }).code, 'RESTORE_FAILED');
    assert.equal(new BackupFailedError({ dbPath: ws.dbPath, cause: new Error('x') }).code, 'BACKUP_FAILED');
    assert.equal(new BackupIntegrityError({ backupPath: missingPath, details: ['bad'] }).code, 'BACKUP_INTEGRITY_FAILED');
  } finally {
    ws.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* CLI wiring end to end                                                      */
/* -------------------------------------------------------------------------- */

test('backup and restore CLI entry points round-trip a database', () => {
  const ws = makeWorkspace();
  try {
    const db = createLiveDb(ws.dbPath);
    db.close();

    const backupRun = spawnSync(
      process.execPath,
      [
        'scripts/node-run.mjs',
        'scripts/backup.ts',
        '--db',
        ws.dbPath,
        '--dir',
        ws.backupDir,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(backupRun.status, 0, backupRun.stderr);
    const backupReport = JSON.parse(backupRun.stdout);
    assert.equal(backupReport.integrity, 'ok');
    assert.ok(existsSync(backupReport.backupPath));
    assert.match(
      path.basename(backupReport.backupPath),
      /^cookella-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(-\d+)?\.db$/,
    );

    // Mutate the live database.
    const live = new DatabaseSync(ws.dbPath);
    live.prepare('DELETE FROM recipes').run();
    live.close();

    const restoreRun = spawnSync(
      process.execPath,
      [
        'scripts/node-run.mjs',
        'scripts/restore.ts',
        backupReport.backupPath,
        '--db',
        ws.dbPath,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(restoreRun.status, 0, restoreRun.stderr);
    const restoreReport = JSON.parse(restoreRun.stdout);
    assert.equal(restoreReport.integrity, 'ok');
    assert.equal(restoreReport.backupPath, backupReport.backupPath);

    const reopened = new DatabaseSync(ws.dbPath, { readOnly: true });
    try {
      assert.deepEqual(readAllRows(reopened), ORIGINAL_ROWS);
    } finally {
      reopened.close();
    }

    // CLI failure path: missing backup exits 1 with the typed code on stderr.
    const bytesBefore = readFileSync(ws.dbPath);
    const missingRun = spawnSync(
      process.execPath,
      [
        'scripts/node-run.mjs',
        'scripts/restore.ts',
        path.join(ws.root, 'missing.db'),
        '--db',
        ws.dbPath,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(missingRun.status, 1);
    assert.match(missingRun.stderr, /RESTORE_BACKUP_NOT_FOUND/);
    assert.deepEqual(readFileSync(ws.dbPath), bytesBefore);
  } finally {
    ws.cleanup();
  }
});

test('package.json wires the backup and restore npm scripts', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.backup, 'node scripts/node-run.mjs scripts/backup.ts');
  assert.equal(pkg.scripts.restore, 'node scripts/node-run.mjs scripts/restore.ts');
});

/* -------------------------------------------------------------------------- */
/* Source scan: no network access                                             */
/* -------------------------------------------------------------------------- */

test('backup and restore scripts perform no network access (source scan)', () => {
  const files = ['scripts/backup.ts', 'scripts/restore.ts'];
  const forbidden = [
    ['network builtin import', /\bfrom\s+['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns)(?:\/[^'"]*)?['"]/],
    ['network builtin require', /\brequire\s*\(\s*['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns)(?:\/[^'"]*)?['"]\s*\)/],
    ['dynamic network import', /\bimport\s*\(\s*['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns)(?:\/[^'"]*)?['"]\s*\)/],
    ['fetch call', /\bfetch\s*\(/],
    ['XMLHttpRequest', /\bXMLHttpRequest\b/],
    ['WebSocket', /\bWebSocket\b/],
    ['EventSource', /\bEventSource\b/],
    ['undici', /\bundici\b/],
    ['axios', /\baxios\b/],
    ['node-fetch', /\bnode-fetch\b/],
    ['third-party URL', /https?:\/\//i],
  ];

  for (const file of files) {
    const source = readFileSync(path.join(REPO_ROOT, file), 'utf8');
    for (const [label, pattern] of forbidden) {
      assert.equal(
        pattern.test(source),
        false,
        `${file} must not match ${label} (${pattern})`,
      );
    }

    // Every static import must be a node: builtin or the sibling script.
    const specifiers = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map(
      (match) => match[1],
    );
    assert.ok(specifiers.length > 0, `${file} should import modules`);
    for (const specifier of specifiers) {
      const allowed =
        specifier.startsWith('node:') || specifier === './backup.ts';
      assert.ok(allowed, `${file} imports disallowed module ${specifier}`);
    }
  }
});
