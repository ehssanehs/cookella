import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  SQLITE_FLAG,
  buildNodeArgs,
  needsSqliteFlag,
  parseNodeVersion,
  requiresSqliteFlag,
  sqliteFlagsFor,
} from '../scripts/node-run.mjs';

const launcherPath = fileURLToPath(
  new URL('../scripts/node-run.mjs', import.meta.url),
);

test('parseNodeVersion parses plain and v-prefixed releases', () => {
  assert.deepEqual(parseNodeVersion('v22.5.0'), {
    major: 22,
    minor: 5,
    patch: 0,
    prerelease: null,
  });
  assert.deepEqual(parseNodeVersion('23.4.1'), {
    major: 23,
    minor: 4,
    patch: 1,
    prerelease: null,
  });
  assert.deepEqual(parseNodeVersion('v23.0.0-rc.1'), {
    major: 23,
    minor: 0,
    patch: 0,
    prerelease: 'rc.1',
  });
});

test('parseNodeVersion rejects malformed version strings', () => {
  for (const value of ['', '22', 'v22.5', 'latest', null, undefined, 22]) {
    assert.equal(parseNodeVersion(value), null, `expected null for ${String(value)}`);
  }
});

// Representative Node 20, 22 and 23 releases (plus 24/26 for the modern
// unflagged releases) with the expected flag decision.
const decisionTable = [
  // Node 20: node:sqlite does not exist, so there is no flag to add.
  ['v20.0.0', false],
  ['v20.11.1', false],
  ['v20.19.4', false],

  // Node 22: added behind the flag in 22.5.0, unflagged in 22.13.0.
  ['v22.4.1', false],
  ['v22.5.0', true],
  ['v22.5.0-rc.1', true],
  ['v22.6.0', true],
  ['v22.12.0', true],
  ['v22.12.99', true],
  ['v22.13.0', false],
  ['v22.13.0-rc.1', false],
  ['v22.14.0', false],
  ['v22.17.0', false],
  ['22.5.0', true],
  ['22.13.0', false],

  // Node 23: all 23.0-23.3 releases still need the flag; 23.4.0 drops it.
  ['v23.0.0', true],
  ['v23.0.0-rc.1', true],
  ['v23.3.1', true],
  ['v23.4.0', false],
  ['v23.11.1', false],

  // Node 24+ never needs the flag.
  ['v24.0.0', false],
  ['v25.0.0', false],
  ['v26.12.1', false],

  // Unknown versions never get an experimental flag injected.
  ['', false],
  ['not-a-version', false],
];

for (const [version, expected] of decisionTable) {
  test(`requiresSqliteFlag(${JSON.stringify(version)}) === ${expected}`, () => {
    assert.equal(requiresSqliteFlag(version), expected);
    assert.equal(needsSqliteFlag(version), expected);
    assert.deepEqual(
      sqliteFlagsFor(version),
      expected ? [SQLITE_FLAG] : [],
    );
  });
}

test('buildNodeArgs prepends the flag only when required', () => {
  assert.deepEqual(buildNodeArgs('v22.5.0', ['--test', 'test/example.test.mjs']), [
    '--experimental-sqlite',
    '--test',
    'test/example.test.mjs',
  ]);
  assert.deepEqual(buildNodeArgs('v22.13.0', ['--test']), ['--test']);
  assert.deepEqual(buildNodeArgs('v23.0.0', ['scripts/seed.mjs']), [
    '--experimental-sqlite',
    'scripts/seed.mjs',
  ]);
  assert.deepEqual(buildNodeArgs('v23.4.0', ['scripts/seed.mjs']), [
    'scripts/seed.mjs',
  ]);
  // The caller's array must not be mutated.
  const input = ['--test'];
  buildNodeArgs('v22.5.0', input);
  assert.deepEqual(input, ['--test']);
});

test('CLI probe imports node:sqlite and prints a success marker', () => {
  const result = spawnSync(
    process.execPath,
    [launcherPath, '-e', "require('node:sqlite')"],
    { encoding: 'utf8' },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /node:sqlite import OK/);
});
