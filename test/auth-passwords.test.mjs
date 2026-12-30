import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_SCRYPT_PARAMS,
  MAX_PASSWORD_BYTES,
  PASSWORD_HASH_SCHEME,
  SCRYPT_BOUNDS,
  hashPassword,
  hashPasswordSync,
  needsRehash,
  normalizeScryptParams,
  parsePasswordHash,
  verifyPassword,
  verifyPasswordSync,
} from '../src/server/domain/auth/passwords.ts';

/* -------------------------------------------------------------------------- */
/* Fixtures and helpers                                                       */
/* -------------------------------------------------------------------------- */

// A distinctive passphrase: long enough that an accidental occurrence in a
// base64url salt/hash segment is effectively impossible, so the "no plaintext
// substring" assertions are meaningful.
const PASSWORD = 'Correct-Horse-Battery-Staple-2024!cookella';

// Fast work factor for most tests (still well above trivial); the default
// policy is exercised separately.
const FAST_PARAMS = { N: 1024, r: 8, p: 1 };

const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function flipBase64UrlChar(text, index) {
  const current = text[index];
  const position = BASE64URL_ALPHABET.indexOf(current);
  assert.ok(position >= 0, `expected base64url char at index ${index}`);
  const next = BASE64URL_ALPHABET[(position + 1) % BASE64URL_ALPHABET.length];
  return text.slice(0, index) + next + text.slice(index + 1);
}

const AUTH_DIR = fileURLToPath(new URL('../src/server/domain/auth/', import.meta.url));
const PASSWORDS_PATH = path.join(AUTH_DIR, 'passwords.ts');

/* -------------------------------------------------------------------------- */
/* Policy and stored format                                                   */
/* -------------------------------------------------------------------------- */

test('DEFAULT_SCRYPT_PARAMS documents the default work factor and is frozen', () => {
  assert.equal(PASSWORD_HASH_SCHEME, 'scrypt');
  assert.equal(Object.isFrozen(DEFAULT_SCRYPT_PARAMS), true);
  assert.equal(Object.isFrozen(SCRYPT_BOUNDS), true);
  assert.deepEqual(DEFAULT_SCRYPT_PARAMS, {
    N: 16384,
    r: 8,
    p: 1,
    keyLength: 64,
    saltLength: 16,
  });
  // The default cost sits comfortably inside the validated bounds.
  assert.ok(DEFAULT_SCRYPT_PARAMS.N >= SCRYPT_BOUNDS.minN);
  assert.ok(DEFAULT_SCRYPT_PARAMS.N <= SCRYPT_BOUNDS.maxN);
  assert.ok(DEFAULT_SCRYPT_PARAMS.N >= 16384, 'default cost N must be at least 2^14');
});

test('the default policy produces a scrypt hash with a random salt that round-trips', async () => {
  const first = await hashPassword(PASSWORD);
  const second = await hashPassword(PASSWORD);

  assert.notEqual(first, second);
  assert.equal(await verifyPassword(PASSWORD, first), true);
  assert.equal(await verifyPassword(PASSWORD, second), true);
  assert.equal(verifyPasswordSync(PASSWORD, first), true);
  assert.equal(verifyPasswordSync(PASSWORD, second), true);

  const parsed = parsePasswordHash(first);
  assert.notEqual(parsed, null);
  assert.equal(parsed.scheme, 'scrypt');
  assert.deepEqual(parsed.params, DEFAULT_SCRYPT_PARAMS);
  assert.equal(parsed.salt.length, DEFAULT_SCRYPT_PARAMS.saltLength);
  assert.equal(parsed.hash.length, DEFAULT_SCRYPT_PARAMS.keyLength);
  // The work factor is written explicitly into the stored text.
  assert.match(first, /^scrypt\$N=16384,r=8,p=1,l=64\$/);
  assert.equal(parsePasswordHash(second).params.N, 16384);
});

test('hashing the same password twice yields different stored values that both verify', async () => {
  const first = hashPasswordSync(PASSWORD, FAST_PARAMS);
  const second = hashPasswordSync(PASSWORD, FAST_PARAMS);

  assert.notEqual(first, second);
  assert.equal(verifyPasswordSync(PASSWORD, first), true);
  assert.equal(verifyPasswordSync(PASSWORD, second), true);
  assert.equal(await verifyPassword(PASSWORD, first), true);
  assert.equal(await verifyPassword(PASSWORD, second), true);

  const firstSalt = parsePasswordHash(first).salt;
  const secondSalt = parsePasswordHash(second).salt;
  assert.notDeepEqual(firstSalt, secondSalt);
  assert.equal(firstSalt.length, 16);
  assert.equal(secondSalt.length, 16);

  // The async and sync hashing paths agree with each other.
  const third = await hashPassword(PASSWORD, FAST_PARAMS);
  assert.notEqual(third, first);
  assert.notEqual(third, second);
  assert.equal(verifyPasswordSync(PASSWORD, third), true);
  assert.equal(await verifyPassword(PASSWORD, first), true);
});

test('each hash draws a fresh random salt', () => {
  const salts = new Set();
  for (let index = 0; index < 8; index += 1) {
    const stored = hashPasswordSync(PASSWORD, FAST_PARAMS);
    const parsed = parsePasswordHash(stored);
    assert.notEqual(parsed, null);
    assert.equal(parsed.salt.length, DEFAULT_SCRYPT_PARAMS.saltLength);
    salts.add(parsed.salt.toString('base64url'));
  }
  assert.equal(salts.size, 8, 'every hash must use a distinct salt');
});

test('stored representation contains a salt and work-factor parameters, and no plaintext substring', () => {
  const stored = hashPasswordSync(PASSWORD, FAST_PARAMS);
  const parts = stored.split('$');

  assert.equal(parts.length, 4);
  const [scheme, params, saltSegment, hashSegment] = parts;

  // Scheme, work factor, salt, digest.
  assert.equal(scheme, 'scrypt');
  assert.equal(params, 'N=1024,r=8,p=1,l=64');
  assert.match(params, /\bN=1024\b/); // cost / CPU-memory work factor
  assert.match(params, /\br=8\b/); // block size
  assert.match(params, /\bp=1\b/); // parallelisation
  assert.match(params, /\bl=64\b/); // derived key length
  assert.match(saltSegment, /^[A-Za-z0-9_-]+$/);
  assert.match(hashSegment, /^[A-Za-z0-9_-]+$/);

  // Salt is 16 random bytes, digest is 64 bytes, both canonical base64url.
  const salt = Buffer.from(saltSegment, 'base64url');
  const hash = Buffer.from(hashSegment, 'base64url');
  assert.equal(salt.length, 16);
  assert.equal(hash.length, 64);
  assert.equal(salt.toString('base64url'), saltSegment);
  assert.equal(hash.toString('base64url'), hashSegment);

  // Neither the whole password nor recognizable fragments appear anywhere in
  // the stored value, in any case, nor in any of its decoded segments.
  assert.equal(stored.includes(PASSWORD), false);
  assert.equal(stored.toLowerCase().includes(PASSWORD.toLowerCase()), false);
  for (const fragment of ['Correct', 'Horse', 'Battery', 'Staple', 'cookella', '2024']) {
    assert.equal(stored.includes(fragment), false, `stored value must not contain ${fragment}`);
    assert.equal(stored.toLowerCase().includes(fragment.toLowerCase()), false);
    assert.equal(salt.toString('latin1').includes(fragment), false);
    assert.equal(hash.toString('latin1').includes(fragment), false);
  }

  // The same holds for the default policy and for stored hashes of a short,
  // easily-encodable password (no plaintext is ever concatenated or embedded).
  const shortPassword = 'plaintext';
  const defaultStored = hashPasswordSync(shortPassword);
  assert.equal(defaultStored.includes(shortPassword), false);
  assert.equal(defaultStored.split('$').length, 4);
  assert.match(defaultStored, /^scrypt\$N=16384,r=8,p=1,l=64\$/);
});

/* -------------------------------------------------------------------------- */
/* Wrong password and tampered hashes                                         */
/* -------------------------------------------------------------------------- */

test('verification fails for a wrong password', async () => {
  const stored = hashPasswordSync(PASSWORD, FAST_PARAMS);

  const wrongPasswords = [
    PASSWORD.slice(0, -1), // correct password minus the last character
    PASSWORD + 'x', // extra character
    'x' + PASSWORD,
    PASSWORD.toUpperCase(),
    PASSWORD.toLowerCase(),
    PASSWORD + ' ',
    ' ' + PASSWORD,
    'Correct-Horse-Battery-Staple-2024!cookell', // valid prefix
    '',
    'something else entirely',
    // A different password that happens to be the same length.
    'Wrong-Wrong-Wrong-Wrong-Wrong-Wrong-2024!cookella',
  ];

  for (const wrong of wrongPasswords) {
    assert.notEqual(wrong, PASSWORD, 'fixture must not equal the real password');
    assert.equal(verifyPasswordSync(wrong, stored), false, `sync: ${JSON.stringify(wrong)}`);
    assert.equal(await verifyPassword(wrong, stored), false, `async: ${JSON.stringify(wrong)}`);
  }

  // Sanity: the stored value itself still verifies with the right password.
  assert.equal(verifyPasswordSync(PASSWORD, stored), true);
  assert.equal(await verifyPassword(PASSWORD, stored), true);
});

test('verification fails for a tampered hash', async () => {
  const stored = hashPasswordSync(PASSWORD, FAST_PARAMS);
  const [scheme, params, salt, hash] = stored.split('$');

  const tamperedValues = {
    // A single flipped character in the digest (first and last positions).
    firstDigestChar: [scheme, params, salt, flipBase64UrlChar(hash, 0)].join('$'),
    lastDigestChar: [scheme, params, salt, flipBase64UrlChar(hash, hash.length - 1)].join('$'),
    // A flipped character in the salt changes the derivation input.
    salt: [scheme, params, flipBase64UrlChar(salt, 3), hash].join('$'),
    // Truncated digest (no longer matches l=64 / the stored key length).
    truncatedDigest: [scheme, params, salt, hash.slice(0, -4)].join('$'),
    // Truncated salt (decodes to fewer bytes than allowed at minimum / policy).
    truncatedSalt: [scheme, params, salt.slice(0, -8), hash].join('$'),
    // Swapped digest and salt segments.
    swapped: [scheme, params, hash, salt].join('$'),
    // Unicode/lookalike character injected into the digest.
    homoglyph: [scheme, params, salt, hash.slice(0, 5) + 'é' + hash.slice(6)].join('$'),
    // Work factor changed to another valid cost: derivation differs.
    changedCost: [scheme, params.replace('N=1024', 'N=2048'), salt, hash].join('$'),
    // Work factor changed to a non-power-of-two: rejected at parse time.
    nonPowerOfTwoCost: [scheme, 'N=1025,r=8,p=1,l=64', salt, hash].join('$'),
    // Declared key length disagrees with the digest length.
    mismatchedLength: [scheme, params.replace('l=64', 'l=32'), salt, hash].join('$'),
    // Wrong scheme identifier.
    wrongScheme: ['bcrypt', params, salt, hash].join('$'),
  };

  for (const [name, tampered] of Object.entries(tamperedValues)) {
    assert.notEqual(tampered, stored, `${name} must differ from the stored value`);
    assert.equal(verifyPasswordSync(PASSWORD, tampered), false, `sync tampered: ${name}`);
    assert.equal(await verifyPassword(PASSWORD, tampered), false, `async tampered: ${name}`);
  }

  // Sanity: the untampered value still verifies.
  assert.equal(verifyPasswordSync(PASSWORD, stored), true);
});

test('verification fails closed for malformed stored values and never reaches the KDF', async () => {
  const stored = hashPasswordSync(PASSWORD, FAST_PARAMS);
  const [scheme, params, salt, hash] = stored.split('$');
  const giantCost = ['scrypt', 'N=1073741824,r=8,p=1,l=64', salt, hash].join('$');

  const malformed = [
    undefined,
    null,
    '',
    ' ',
    0,
    42,
    {},
    [],
    true,
    Symbol('stored'),
    'not-a-hash',
    'scrypt',
    'scrypt$',
    `${stored}$extra`,
    stored.slice(0, -1),
    [scheme, params, salt].join('$'),
    [scheme, params, salt, hash, 'tail'].join('$'),
    [scheme, params, '*'.repeat(16), hash].join('$'),
    [scheme, params, salt, '***'].join('$'),
    [scheme, params, salt, ''].join('$'),
    [scheme, '', salt, hash].join('$'),
    [scheme, 'N=0,r=0,p=0,l=0', salt, hash].join('$'),
    [scheme, 'N=1073741824,r=8,p=1,l=64', salt, hash].join('$'),
    [scheme, 'N=1024,r=99,p=1,l=64', salt, hash].join('$'),
    [scheme, 'N=01024,r=8,p=1,l=64', salt, hash].join('$'), // non-canonical params
    [scheme, `${params},x=1`, salt, hash].join('$'),
    [scheme, params, `${salt}=`, hash].join('$'), // padded base64url
    [scheme, params, salt, `${hash}\n`].join('$'), // trailing newline
    `${scheme}$${params}$${salt}$${hash}\n`,
    [scheme, params, salt, hash, hash].join('$'),
    'scrypt$ ' + params + '$' + salt + '$' + hash,
  ];

  for (const value of malformed) {
    assert.equal(verifyPasswordSync(PASSWORD, value), false, `sync: ${String(value)}`);
    assert.equal(await verifyPassword(PASSWORD, value), false, `async: ${String(value)}`);
  }

  // Implausible work factors parse to null without any attempt to derive a key.
  assert.equal(parsePasswordHash(giantCost), null);
  assert.equal(parsePasswordHash(stored).params.N, 1024);

  // Non-string / unusable password inputs are simply refused as false.
  for (const value of [null, undefined, 42, {}, '', 'x'.repeat(MAX_PASSWORD_BYTES + 1)]) {
    assert.equal(verifyPasswordSync(value, stored), false);
    assert.equal(await verifyPassword(value, stored), false);
  }
});

/* -------------------------------------------------------------------------- */
/* Configurable work factor and parameter validation                          */
/* -------------------------------------------------------------------------- */

test('work factor and key parameters are configurable per hash', async () => {
  const custom = { N: 2048, r: 4, p: 2, keyLength: 48, saltLength: 24 };
  const stored = await hashPassword(PASSWORD, custom);
  const parsed = parsePasswordHash(stored);

  assert.notEqual(parsed, null);
  assert.deepEqual(parsed.params, custom);
  assert.equal(stored.split('$')[1], 'N=2048,r=4,p=2,l=48');
  assert.equal(parsed.salt.length, 24);
  assert.equal(parsed.hash.length, 48);

  assert.equal(await verifyPassword(PASSWORD, stored), true);
  assert.equal(verifyPasswordSync(PASSWORD, stored), true);
  assert.equal(verifyPasswordSync('wrong password', stored), false);
  assert.equal(await verifyPassword('wrong password', stored), false);

  // Overrides fill in whatever is not specified from the defaults.
  const partial = parsePasswordHash(hashPasswordSync(PASSWORD, { N: 1024 }));
  assert.notEqual(partial, null);
  assert.deepEqual(partial.params, { ...DEFAULT_SCRYPT_PARAMS, N: 1024 });

  // Sync-produced hashes verify through the async API and vice versa.
  const syncHash = hashPasswordSync(PASSWORD, { N: 1024, p: 3 });
  assert.equal(await verifyPassword(PASSWORD, syncHash), true);
  const asyncHash = await hashPassword(PASSWORD, { N: 1024, p: 3 });
  assert.equal(verifyPasswordSync(PASSWORD, asyncHash), true);

  // A different p produces a different key from the same password and salt,
  // proving the parallelisation parameter is actually fed to scrypt.
  assert.notDeepEqual(parsePasswordHash(asyncHash).hash, parsePasswordHash(syncHash).hash);
});

test('normalizeScryptParams accepts valid overrides and rejects unsafe work factors', () => {
  assert.deepEqual(normalizeScryptParams(), DEFAULT_SCRYPT_PARAMS);
  assert.deepEqual(normalizeScryptParams({}), DEFAULT_SCRYPT_PARAMS);
  assert.deepEqual(normalizeScryptParams(null), DEFAULT_SCRYPT_PARAMS);
  assert.deepEqual(normalizeScryptParams({ N: 1024, p: 2 }), {
    ...DEFAULT_SCRYPT_PARAMS,
    N: 1024,
    p: 2,
  });
  assert.deepEqual(
    normalizeScryptParams({ N: 262144, r: 8 }),
    { N: 262144, r: 8, p: 1, keyLength: 64, saltLength: 16 },
  );

  // The returned parameter set is a fresh, plain object.
  const resolved = normalizeScryptParams({ N: 1024 });
  assert.notEqual(resolved, DEFAULT_SCRYPT_PARAMS);
  assert.equal(Object.isFrozen(resolved), false);

  const rejected = [
    { N: 512 }, // below minN
    { N: 1000 }, // not a power of two
    { N: 2 ** 19 }, // above maxN
    { N: 16384.5 }, // non-integer
    { N: '16384' }, // wrong type
    { N: NaN },
    { N: Infinity },
    { r: 0 },
    { r: -1 },
    { r: 17 },
    { p: 0 },
    { p: 9 },
    { keyLength: 16 },
    { keyLength: 129 },
    { keyLength: 64.5 },
    { saltLength: 4 },
    { saltLength: 65 },
    { N: 262144, r: 16 }, // 128 * N * r = 512 MiB > maxMemoryBytes
    { N: 262144, r: 9 }, // 128 * N * r = 288 MiB > maxMemoryBytes
  ];

  // Exactly at the memory cap (128 * 131072 * 16 = 256 MiB) is allowed.
  assert.deepEqual(normalizeScryptParams({ N: 1 << 17, r: 16 }), {
    N: 1 << 17,
    r: 16,
    p: 1,
    keyLength: 64,
    saltLength: 16,
  });

  for (const overrides of rejected) {
    assert.throws(
      () => normalizeScryptParams(overrides),
      (error) => error instanceof TypeError || error instanceof RangeError,
      `expected rejection for ${JSON.stringify(overrides)}`,
    );
  }

  assert.throws(() => normalizeScryptParams('not-an-object'), TypeError);
  assert.throws(() => normalizeScryptParams([]), TypeError);
  assert.throws(() => normalizeScryptParams(42), TypeError);

  // Hashing/verification propagate the same validation for bad work factors.
  assert.throws(() => hashPasswordSync(PASSWORD, { N: 1000 }), RangeError);
  assert.rejects(hashPassword(PASSWORD, { r: 0 }), RangeError);
});

test('hashing refuses invalid passwords without echoing them', async () => {
  for (const value of [undefined, null, 42, {}, [], true, Symbol('pw')]) {
    assert.throws(() => hashPasswordSync(value), TypeError);
    await assert.rejects(hashPassword(value), TypeError);
  }

  assert.throws(() => hashPasswordSync(''), RangeError);
  assert.throws(() => hashPasswordSync('x'.repeat(MAX_PASSWORD_BYTES + 1)), RangeError);
  await assert.rejects(hashPassword(''), RangeError);
  await assert.rejects(hashPassword('x'.repeat(MAX_PASSWORD_BYTES + 1)), RangeError);

  // Error messages never contain the supplied password.
  const longSecret = `Never-Print-Me-${'z'.repeat(64)}`;
  try {
    hashPasswordSync(longSecret + 'x'.repeat(MAX_PASSWORD_BYTES));
    assert.fail('expected hashPasswordSync to throw for an over-long password');
  } catch (error) {
    assert.ok(error instanceof RangeError);
    assert.equal(error.message.includes(longSecret), false);
    assert.equal(error.message.includes('Never-Print-Me'), false);
    assert.ok(!error.message.includes('z'.repeat(64)), 'message must not echo password bytes');
  }

  // Length is measured in UTF-8 bytes, not UTF-16 code units: 600 Persian
  // characters are 1200 bytes, which exceeds the 1024-byte cap.
  assert.throws(() => hashPasswordSync('آ'.repeat(600)), RangeError);
  assert.equal(Buffer.byteLength('آ'.repeat(600), 'utf8') > MAX_PASSWORD_BYTES, true);
  // A password exactly at the cap is still accepted.
  const atCap = 'a'.repeat(MAX_PASSWORD_BYTES);
  assert.equal(verifyPasswordSync(atCap, hashPasswordSync(atCap, FAST_PARAMS)), true);
});

test('Unicode passwords round-trip exactly as their UTF-8 bytes', () => {
  const passwords = [
    'رمز-عبور-کوکلا-۱۴۰۳',
    'Crème brûlée 🍮 — 4 tsp salt',
    '  leading and trailing spaces  ',
    'a'.repeat(MAX_PASSWORD_BYTES),
    'pass\u0000word',
    'e\u0301',
  ];

  for (const password of passwords) {
    const stored = hashPasswordSync(password, FAST_PARAMS);
    assert.equal(verifyPasswordSync(password, stored), true, JSON.stringify(password));
    assert.equal(stored.includes(password), false, 'stored value must not embed the password');
  }

  // Composed and decomposed spellings are different byte sequences and are
  // treated as different passwords (no silent normalization).
  const composed = hashPasswordSync('Café', FAST_PARAMS);
  assert.equal(verifyPasswordSync('Café', composed), true);
  assert.equal(verifyPasswordSync('Cafe\u0301', composed), false);

  // A NUL byte is data, not a terminator: 'pass\0word' is not 'pass'.
  const withNul = hashPasswordSync('pass\u0000word', FAST_PARAMS);
  assert.equal(verifyPasswordSync('pass\u0000word', withNul), true);
  assert.equal(verifyPasswordSync('pass', withNul), false);
  assert.equal(verifyPasswordSync('pass\u0000wordx', withNul), false);

  // Emoji outside the BMP (surrogate pair) is preserved.
  const emoji = hashPasswordSync('🍮🍜🔐', FAST_PARAMS);
  assert.equal(verifyPasswordSync('🍮🍜🔐', emoji), true);
  assert.equal(verifyPasswordSync('🍮🍜', emoji), false);
});

/* -------------------------------------------------------------------------- */
/* Policy upgrades                                                            */
/* -------------------------------------------------------------------------- */

test('needsRehash reports whether a stored hash is weaker than the current policy', () => {
  const weak = hashPasswordSync(PASSWORD, { N: 1024 });
  const defaultPolicy = hashPasswordSync(PASSWORD);
  const stronger = hashPasswordSync(PASSWORD, { N: 32768 });
  const lowBlockSize = hashPasswordSync(PASSWORD, { N: 16384, r: 4 });
  const shortKey = hashPasswordSync(PASSWORD, { N: 16384, keyLength: 48 });
  const longKey = hashPasswordSync(PASSWORD, { N: 16384, keyLength: 96 });
  const longSalt = hashPasswordSync(PASSWORD, { N: 16384, saltLength: 24 });

  // Below the default policy (N < 16384) -> rehash with default target.
  assert.equal(needsRehash(weak), true);
  // Matches an explicit target exactly -> no rehash.
  assert.equal(needsRehash(weak, { N: 1024 }), false);
  assert.equal(needsRehash(defaultPolicy), false);
  // A stored hash stronger than the target is never downgraded.
  assert.equal(needsRehash(stronger), false);
  assert.equal(needsRehash(stronger, { N: 1024 }), false);
  // Any weaker individual parameter triggers a rehash.
  assert.equal(needsRehash(lowBlockSize), true);
  assert.equal(needsRehash(shortKey), true);
  assert.equal(needsRehash(hashPasswordSync(PASSWORD, { N: 16384, p: 1, r: 8, keyLength: 64, saltLength: 16 })), false);
  // Stronger or longer non-strength parameters do not.
  assert.equal(needsRehash(longKey), false);
  assert.equal(needsRehash(longSalt), false);
  // Lowering p below the target is weaker; raising it is fine.
  assert.equal(needsRehash(hashPasswordSync(PASSWORD, { N: 16384, p: 1 }), { p: 2 }), true);
  assert.equal(needsRehash(hashPasswordSync(PASSWORD, { N: 16384, p: 2 }), { p: 2 }), false);
  // Unparseable stored values and invalid targets fail safe -> true.
  assert.equal(needsRehash('not-a-hash'), true);
  assert.equal(needsRehash(null), true);
  assert.equal(needsRehash(undefined), true);
  assert.equal(needsRehash(weak, { N: 1000 }), true);
});

/* -------------------------------------------------------------------------- */
/* Source scans: no password logging, constant-time comparison                */
/* -------------------------------------------------------------------------- */

/**
 * Heuristic source sanitizer for the scans below. Removes comments and the
 * contents of single/double-quoted strings and template literals, while
 * keeping template interpolations (`${...}`) because those are code. This
 * keeps the scans focused on real call sites and identifiers rather than on
 * prose or message text.
 */
function sanitizeSource(source) {
  let out = '';
  let index = 0;

  const readQuoted = (start) => {
    const quote = source[start];
    let i = start + 1;
    while (i < source.length) {
      const ch = source[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) return i + 1;
      if (ch === '\n') return i + 1; // unterminated string: stop at the line end
      i += 1;
    }
    return i;
  };

  const readTemplate = (start) => {
    let i = start + 1;
    let text = "''";
    while (i < source.length) {
      const ch = source[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        i += 1;
        break;
      }
      if (ch === '$' && source[i + 1] === '{') {
        // Keep the interpolated expression: it is code, not string data.
        let depth = 0;
        let end = i + 1;
        for (; end < source.length; end += 1) {
          const c = source[end];
          if (c === '{') depth += 1;
          else if (c === '}') {
            depth -= 1;
            if (depth === 0) break;
          }
        }
        text += ` ${sanitizeSource(source.slice(i + 2, Math.max(i + 2, end)))} `;
        i = end + 1;
        continue;
      }
      i += 1;
    }
    return { text, next: i };
  };

  while (index < source.length) {
    const ch = source[index];
    const next = source[index + 1];

    if (ch === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        index += 1;
      }
      index += 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      index = readQuoted(index);
      out += "''";
      continue;
    }
    if (ch === '`') {
      const template = readTemplate(index);
      out += template.text;
      index = template.next;
      continue;
    }
    out += ch;
    index += 1;
  }

  return out;
}

// Logging entry points: console.*, logger.*, log.*, bare log(...), and the
// common log-level helper names (info, warn, error, debug, trace, fatal).
const LOG_CALL_PATTERN =
  /\b(?:console|logger|log|logInfo|logWarn|logError|logDebug|info|warn|error|debug|trace|fatal|verbose)\b(?:\s*\.\s*[A-Za-z_$][\w$]*)?\s*\(/g;

// Identifier fragments that indicate a secret is being passed to a call.
const SENSITIVE_ARGUMENT_PATTERN =
  /\b(?:pass|password|passwords|passwd|pwd|passphrase|passcode|plaintext|secret|secrets|credential|credentials)\b/i;

/** Reads the argument list of the call whose opening parenthesis is at `open`. */
function readCallArguments(source, open) {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  return source.slice(open + 1);
}

/** Returns every match of the logging-call pattern in sanitized source. */
function findLoggingCalls(sanitizedSource) {
  const calls = [];
  LOG_CALL_PATTERN.lastIndex = 0;
  let match;
  while ((match = LOG_CALL_PATTERN.exec(sanitizedSource)) !== null) {
    const open = match.index + match[0].length - 1;
    calls.push({
      call: match[0],
      argumentsText: readCallArguments(sanitizedSource, open).trim(),
    });
  }
  return calls;
}

/** Returns logging calls whose arguments mention a password-like identifier. */
function scanForPasswordLogging(source) {
  return findLoggingCalls(sanitizeSource(source)).filter((entry) =>
    SENSITIVE_ARGUMENT_PATTERN.test(entry.argumentsText),
  );
}

function listSourceFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listSourceFiles(full));
    else if (/\.(?:ts|tsx|mjs|cjs|js)$/.test(entry.name)) files.push(full);
  }
  return files.sort();
}

test('the password-logging scanner detects logging calls that receive a password', () => {
  const shouldBeDetected = [
    'console.log(password);',
    "console.info('login attempt', password);",
    'logger.debug({ password: plaintextPassword });',
    'logger.warn("retry", req.body.passwd);',
    'auditLog.error(user.password);',
    'logError(`failed for ${password}`);',
    'console.error("hash failure: " + secret);',
    'info(credentials);',
    'log(`attempt`, `pw=${pwd}`);',
    'console.log({ nested: { passphrase: userPassphrase } });',
  ];
  for (const sample of shouldBeDetected) {
    const findings = scanForPasswordLogging(sample);
    assert.ok(findings.length >= 1, `expected detection for: ${sample}`);
  }

  const shouldBeIgnored = [
    "console.error('hash failure', error.message);",
    'console.log("user registered", email);',
    "logger.info({ userId, country }, 'session started');",
    'const hash = hashPassword(password);',
    'const ok = verifyPassword(password, storedHash);',
    'const stored = hashPasswordSync(password, params);',
    'if (password.length === 0) throw new RangeError("empty");',
    "// console.log(password) in a comment must not count",
    "/* logger.info(password) in a block comment must not count */",
    'const secret = "console.log(password)";',
    'const note = `console.log(password) in a template`;',
  ];
  for (const sample of shouldBeIgnored) {
    assert.deepEqual(
      scanForPasswordLogging(sample),
      [],
      `unexpected detection for: ${sample}`,
    );
  }

  // The scanner finds ordinary logging calls (with no password) too, which
  // proves the empty results above are not caused by a dead pattern.
  const plain = findLoggingCalls(
    sanitizeSource("console.log('hello'); logger.info({ ok: true });"),
  );
  assert.equal(plain.length, 2);
});

test('no logging call in src/server/domain/auth receives a password argument', () => {
  const files = listSourceFiles(AUTH_DIR);
  assert.ok(
    files.includes(path.join(AUTH_DIR, 'passwords.ts')),
    'the scan must include src/server/domain/auth/passwords.ts',
  );

  const findings = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const finding of scanForPasswordLogging(source)) {
      findings.push({ file: path.relative(AUTH_DIR, file), ...finding });
    }
  }
  assert.deepEqual(findings, []);

  // The password module itself contains no logging calls at all, so it cannot
  // log a password (or anything else) on any code path.
  const moduleSource = readFileSync(PASSWORDS_PATH, 'utf8');
  assert.deepEqual(findLoggingCalls(sanitizeSource(moduleSource)), []);
  // It stores and returns only the encoded representation; the raw password is
  // never concatenated into the stored value, written to a file, or returned.
  assert.doesNotMatch(moduleSource, /\b(?:appendFile|writeFile|writeFileSync)\b/);
});

test('password verification is pinned to scrypt and timingSafeEqual by source scan', () => {
  const source = readFileSync(PASSWORDS_PATH, 'utf8');
  const code = sanitizeSource(source); // comments and string literals removed

  // 1. The module imports its primitives from node:crypto, including
  //    timingSafeEqual and scrypt (the async and/or sync variants).
  assert.match(
    source,
    /import\s*\{[^}]*\btimingSafeEqual\b[^}]*\}\s*from\s*['"]node:crypto['"]/,
  );
  assert.match(
    source,
    /import\s*\{[^}]*\bscrypt\b[^}]*\}\s*from\s*['"]node:crypto['"]/,
  );

  // 2. Verification actually calls timingSafeEqual through a single helper.
  assert.match(code, /\btimingSafeEqual\s*\(/);
  assert.match(code, /function\s+constantTimeEquals\s*\(/);
  assert.doesNotMatch(code, /\bcreateHash\s*\(/, 'must not fall back to a fast hash');

  // 3. Both verification entry points delegate their digest comparison to the
  //    constant-time helper; neither compares digests with ===, ==, or
  //    Buffer.compare.
  const verifyBodies =
    code.match(
      /export\s+(?:async\s+)?function\s+verifyPassword(?:Sync)?\s*\([^)]*\)[^{]*\{[\s\S]*?\n\}/g,
    ) ?? [];
  assert.equal(verifyBodies.length, 2, 'expected verifyPassword and verifyPasswordSync');
  for (const body of verifyBodies) {
    assert.match(body, /\bconstantTimeEquals\s*\(/);
    assert.doesNotMatch(
      body,
      /parsed\.hash\s*(?:===|!==|==|!=)|(?:===|!==|==|!=)\s*parsed\.hash|Buffer\.compare\s*\(/,
    );
  }
  const helper = code.match(/function\s+constantTimeEquals\s*\([^)]*\)[^{]*\{[\s\S]*?\n\}/);
  assert.notEqual(helper, null);
  assert.match(helper[0], /\btimingSafeEqual\s*\(\s*left\s*,\s*right\s*\)/);

  // 4. Hashing calls scrypt with the validated work factor and a random salt.
  assert.match(code, /\bscryptSync\s*\(/);
  assert.match(code, /\bscryptAsync\s*\(/);
  assert.match(code, /\brandomBytes\s*\(\s*params\.saltLength\s*\)/);
  assert.match(code, /\bN\s*:\s*params\.N\b/);
});
