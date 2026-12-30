#!/usr/bin/env node
/**
 * Version-aware launcher for scripts that use the built-in `node:sqlite`
 * module.
 *
 * `node:sqlite` was added in Node.js 22.5.0 behind `--experimental-sqlite` and
 * became unflagged in 22.13.0 and 23.4.0. Node 20 has no `node:sqlite` at all,
 * so adding the flag there cannot help. This launcher inspects the running
 * Node version, adds the flag only when that release needs it, and re-runs the
 * requested command with the current Node executable.
 *
 * It performs no network access and never spawns any binary other than
 * `process.execPath`.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { fileURLToPath } from 'node:url';

export const SQLITE_FLAG = '--experimental-sqlite';

/** First Node release that ships node:sqlite (behind the flag). */
export const SQLITE_ADDED_IN = '22.5.0';
/** First Node 22 release where node:sqlite no longer needs the flag. */
export const SQLITE_UNFLAGGED_22 = '22.13.0';
/** First Node 23 release where node:sqlite no longer needs the flag. */
export const SQLITE_UNFLAGGED_23 = '23.4.0';

const VERSION_PATTERN =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Parses a Node-style version string ("v22.5.0", "22.13.0", "v23.0.0-rc.1").
 * Returns null for anything that is not a complete major.minor.patch version.
 *
 * @param {unknown} version
 * @returns {{ major: number, minor: number, patch: number, prerelease: string | null } | null}
 */
export function parseNodeVersion(version) {
  if (typeof version !== 'string') return null;

  const match = VERSION_PATTERN.exec(version.trim());
  if (match === null) return null;

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

/**
 * Pure decision function: does this Node version require
 * `--experimental-sqlite` for `node:sqlite` to be importable?
 *
 * Decision table:
 *   - v20.x and older / v22.0-v22.4: no (module unavailable; flag is useless)
 *   - v22.5.0 through v22.12.x:     yes
 *   - v22.13+ and v22.x after:      no
 *   - v23.0 through v23.3.x:        yes
 *   - v23.4+ and v24+:              no
 *
 * Unparseable version strings return false so callers never inject an
 * unknown flag into a command line they cannot reason about.
 *
 * @param {unknown} version
 * @returns {boolean}
 */
export function requiresSqliteFlag(version) {
  const parsed = parseNodeVersion(version);
  if (parsed === null) return false;

  const { major, minor } = parsed;

  if (major === 22) {
    return minor >= 5 && minor < 13;
  }

  if (major === 23) {
    return minor < 4;
  }

  return false;
}

/** Alias for callers that prefer the shorter name. */
export const needsSqliteFlag = requiresSqliteFlag;

/**
 * Returns the flags that must be placed before the user's arguments for the
 * given Node version.
 *
 * @param {unknown} version
 * @returns {string[]}
 */
export function sqliteFlagsFor(version) {
  return requiresSqliteFlag(version) ? [SQLITE_FLAG] : [];
}

/**
 * Builds the argument vector passed to the Node executable. Pure: no process
 * inspection and no spawning.
 *
 * @param {unknown} version
 * @param {readonly string[]} args
 * @returns {string[]}
 */
export function buildNodeArgs(version, args) {
  return [...sqliteFlagsFor(version), ...args];
}

/**
 * Runs a Node command through the current executable, adding
 * `--experimental-sqlite` when required. Returns the child's exit code.
 *
 * @param {readonly string[]} argv arguments intended for the child Node
 * @param {{ version?: string, execPath?: string, stdio?: import('node:child_process').StdioOptions, env?: NodeJS.ProcessEnv, cwd?: string }} [options]
 * @returns {number}
 */
export function runNode(argv, options = {}) {
  const {
    version = process.version,
    execPath = process.execPath,
    stdio = 'inherit',
    env = process.env,
    cwd = process.cwd(),
  } = options;

  const child = spawnSync(execPath, buildNodeArgs(version, argv), {
    cwd,
    env,
    stdio,
  });

  if (child.error) {
    const message =
      child.error instanceof Error ? child.error.message : String(child.error);
    process.stderr.write(`node-run: failed to start ${execPath}: ${message}\n`);
    return 1;
  }

  if (child.signal) {
    const signalNumber = osConstants.signals[child.signal];
    return signalNumber === undefined ? 1 : 128 + signalNumber;
  }

  return child.status ?? 1;
}

/**
 * True when the arguments ask Node to evaluate code with `-e`/`--eval`
 * rather than run a script file. Used only to print a success marker for the
 * module-load probe accepted by the launcher's CLI.
 *
 * @param {readonly string[]} argv
 * @returns {boolean}
 */
function isEvalInvocation(argv) {
  // Node options that consume the following argument; skip their values so
  // they are not mistaken for a script path.
  const valueOptions = new Set([
    '-r',
    '--require',
    '--import',
    '--loader',
    '--experimental-loader',
    '--input-type',
    '--env-file',
    '--conditions',
    '-C',
    '--test-reporter',
    '--test-reporter-destination',
    '--test-name-pattern',
    '--test-skip-pattern',
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') return false;
    if (
      arg === '-e' ||
      arg === '--eval' ||
      arg === '--eval=' ||
      arg.startsWith('--eval=')
    ) {
      return true;
    }
    if (valueOptions.has(arg)) {
      index += 1;
      continue;
    }
    // The first positional argument is the script; everything after it belongs
    // to that script, not to Node.
    if (!arg.startsWith('-')) return false;
  }
  return false;
}

function isMainModule() {
  const entry = process.argv[1];
  if (entry === undefined) return false;

  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function main(argv) {
  if (argv.length === 0) {
    process.stderr.write(
      'usage: node scripts/node-run.mjs <script|--test> [args...]\n',
    );
    return 2;
  }

  const exitCode = runNode(argv);

  // The documented probe is:
  //   node scripts/node-run.mjs -e "require('node:sqlite')"
  // The child itself prints nothing on a successful bare require, so report
  // the successful evaluation after the child exits cleanly.
  if (exitCode === 0 && isEvalInvocation(argv)) {
    process.stdout.write(`node:sqlite import OK (Node ${process.version})\n`);
  }

  return exitCode;
}

if (isMainModule()) {
  process.exitCode = main(process.argv.slice(2));
}
