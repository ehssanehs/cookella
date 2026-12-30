/**
 * Password hashing for Cookella accounts.
 *
 * Uses Node's built-in scrypt key derivation (`node:crypto`) with a fresh
 * random salt per password. The work factor is stored beside the digest so it
 * can be raised over time without invalidating existing hashes, and it is
 * validated against `SCRYPT_BOUNDS` on every read so an untrusted hash row can
 * never request unbounded CPU or memory.
 *
 * Stored format (one ASCII line, suitable for a SQLite TEXT column):
 *
 *   scrypt$N=<cost>,r=<blockSize>,p=<parallelization>,l=<keyLength>$<salt>$<hash>
 *
 * `<salt>` and `<hash>` are unpadded, canonical base64url strings.
 *
 * Design rules:
 *  - Every hash call draws a new salt from `randomBytes`, so hashing the same
 *    password twice always yields two different stored values.
 *  - Verification re-derives the key using the parameters found in the stored
 *    value and compares it with `timingSafeEqual`. Buffer lengths are checked
 *    first because `timingSafeEqual` throws on length mismatch.
 *  - Malformed, truncated, tampered or out-of-policy stored values verify as
 *    `false`; they never throw and never reach the KDF.
 *  - The plaintext password never appears in the stored value, in an error
 *    message, or in any log output. Nothing in this module logs at all, and
 *    thrown errors describe only the problem, never the supplied secret.
 *  - Async variants are preferred on request paths; the sync variants exist
 *    for scripts (seeding, migrations, tests) and share the same derivation.
 */
import {
  randomBytes,
  scrypt as scryptAsync,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';

/** Identifier written at the start of every stored password hash. */
export const PASSWORD_HASH_SCHEME = 'scrypt' as const;

/** Upper bound on the UTF-8 byte length of an accepted password. */
export const MAX_PASSWORD_BYTES = 1024;

/** Longest stored hash text that will be parsed (defensive cap). */
const MAX_HASH_TEXT_LENGTH = 1024;

/** Hard limits for every scrypt parameter. Values outside these are refused. */
export const SCRYPT_BOUNDS = deepFreeze({
  /** Lowest accepted cost N. Production defaults are far above this. */
  minN: 1 << 10, // 1024
  /** Highest accepted cost N. */
  maxN: 1 << 18, // 262144
  minR: 1,
  maxR: 16,
  minP: 1,
  maxP: 8,
  minKeyLength: 32,
  maxKeyLength: 128,
  minSaltLength: 8,
  maxSaltLength: 64,
  /** Ceiling for 128 * N * r (the KDF's working memory) in bytes. */
  maxMemoryBytes: 256 * 1024 * 1024,
  /** Baseline `maxmem` passed to Node's scrypt implementation. */
  defaultMaxmemBytes: 32 * 1024 * 1024,
});

/**
 * Tunable scrypt parameters.
 *
 * `N` is the CPU/memory cost (must be a power of two), `r` the block size and
 * `p` the parallelisation factor. `keyLength` is the derived key length in
 * bytes and `saltLength` the size of the per-password random salt in bytes.
 */
export interface ScryptParams {
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly keyLength: number;
  readonly saltLength: number;
}

/**
 * Default policy: OWASP-style interactive-login parameters (N=2^14, r=8, p=1),
 * a 64-byte derived key and a 16-byte (128-bit) salt.
 */
export const DEFAULT_SCRYPT_PARAMS: ScryptParams = deepFreeze({
  N: 16384,
  r: 8,
  p: 1,
  keyLength: 64,
  saltLength: 16,
});

/** Result of parsing a stored hash. Buffers are the decoded salt and digest. */
export interface ParsedPasswordHash {
  readonly scheme: typeof PASSWORD_HASH_SCHEME;
  readonly params: ScryptParams;
  readonly salt: Buffer;
  readonly hash: Buffer;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Parameter validation                                                       */
/* -------------------------------------------------------------------------- */

function readInteger(
  value: unknown,
  field: keyof ScryptParams,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`Invalid scrypt parameter ${field}: expected a finite number.`);
  }
  if (!Number.isInteger(value)) {
    throw new RangeError(`Invalid scrypt parameter ${field}: expected an integer.`);
  }
  if (value < min || value > max) {
    throw new RangeError(`Invalid scrypt parameter ${field}: expected ${min}..${max}.`);
  }
  return value;
}

/**
 * Resolves partial overrides against `DEFAULT_SCRYPT_PARAMS`, validates every
 * field against `SCRYPT_BOUNDS` and returns a complete parameter set.
 *
 * Rejects (with `TypeError` or `RangeError`, never echoing caller input):
 * non-numeric or non-integer values, `N` that is not a power of two, values
 * outside the bounds, and `N`/`r` combinations whose working memory
 * (128 * N * r bytes) would exceed `SCRYPT_BOUNDS.maxMemoryBytes`.
 */
export function normalizeScryptParams(
  overrides: Partial<ScryptParams> | null = {},
): ScryptParams {
  const input: Partial<ScryptParams> = overrides === null ? {} : overrides;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Scrypt parameters must be an object.');
  }

  const valueFor = (field: keyof ScryptParams): unknown => {
    const candidate = input[field];
    return candidate === undefined ? DEFAULT_SCRYPT_PARAMS[field] : candidate;
  };

  const N = readInteger(valueFor('N'), 'N', SCRYPT_BOUNDS.minN, SCRYPT_BOUNDS.maxN);
  if ((N & (N - 1)) !== 0) {
    throw new RangeError('Invalid scrypt parameter N: must be a power of two.');
  }
  const r = readInteger(valueFor('r'), 'r', SCRYPT_BOUNDS.minR, SCRYPT_BOUNDS.maxR);
  const p = readInteger(valueFor('p'), 'p', SCRYPT_BOUNDS.minP, SCRYPT_BOUNDS.maxP);
  const keyLength = readInteger(
    valueFor('keyLength'),
    'keyLength',
    SCRYPT_BOUNDS.minKeyLength,
    SCRYPT_BOUNDS.maxKeyLength,
  );
  const saltLength = readInteger(
    valueFor('saltLength'),
    'saltLength',
    SCRYPT_BOUNDS.minSaltLength,
    SCRYPT_BOUNDS.maxSaltLength,
  );

  if (128 * N * r > SCRYPT_BOUNDS.maxMemoryBytes) {
    throw new RangeError(
      'Invalid scrypt parameters N and r: working memory exceeds the supported maximum.',
    );
  }

  return { N, r, p, keyLength, saltLength };
}

/** `maxmem` passed to Node: comfortable headroom above the KDF's requirement. */
function maxmemFor(params: ScryptParams): number {
  const required = 128 * params.N * params.r;
  return Math.max(SCRYPT_BOUNDS.defaultMaxmemBytes, required * 2);
}

/* -------------------------------------------------------------------------- */
/* Encoding and parsing                                                       */
/* -------------------------------------------------------------------------- */

const PARAM_SEGMENT_PATTERN = /^N=(\d{1,7}),r=(\d{1,2}),p=(\d{1,2}),l=(\d{1,3})$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function formatParamSegment(params: ScryptParams): string {
  return `N=${params.N},r=${params.r},p=${params.p},l=${params.keyLength}`;
}

function formatPasswordHash(params: ScryptParams, salt: Buffer, hash: Buffer): string {
  return `${PASSWORD_HASH_SCHEME}$${formatParamSegment(params)}$${salt.toString(
    'base64url',
  )}$${hash.toString('base64url')}`;
}

/**
 * Decodes an unpadded base64url segment and rejects any non-canonical spelling
 * (padding, stray characters, impossible lengths) so tampered encodings never
 * reach the key derivation step.
 */
function decodeCanonicalBase64url(segment: string): Buffer | null {
  if (segment.length === 0 || !BASE64URL_PATTERN.test(segment)) return null;
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.length === 0) return null;
  return bytes.toString('base64url') === segment ? bytes : null;
}

/**
 * Parses and validates a stored password hash.
 *
 * Returns `null` for anything that is not a canonical, in-policy scrypt hash
 * produced by this module: wrong segment count or scheme, non-canonical
 * base64url, malformed or non-canonical parameter text, parameters outside
 * `SCRYPT_BOUNDS`, or a digest length that disagrees with the `l=` parameter.
 * Never throws and never performs any key derivation.
 */
export function parsePasswordHash(stored: unknown): ParsedPasswordHash | null {
  if (
    typeof stored !== 'string' ||
    stored.length === 0 ||
    stored.length > MAX_HASH_TEXT_LENGTH
  ) {
    return null;
  }

  const parts = stored.split('$');
  if (parts.length !== 4) return null;

  const [scheme, paramSegment, saltSegment, hashSegment] = parts;
  if (scheme !== PASSWORD_HASH_SCHEME) return null;

  const match = PARAM_SEGMENT_PATTERN.exec(paramSegment);
  if (match === null) return null;

  const salt = decodeCanonicalBase64url(saltSegment);
  const hash = decodeCanonicalBase64url(hashSegment);
  if (salt === null || hash === null) return null;

  let params: ScryptParams;
  try {
    // keyLength and saltLength come from the decoded bytes; the `l=` value in
    // the text is checked for agreement by the canonical form comparison below.
    params = normalizeScryptParams({
      N: Number(match[1]),
      r: Number(match[2]),
      p: Number(match[3]),
      keyLength: hash.length,
      saltLength: salt.length,
    });
  } catch {
    return null;
  }

  if (formatParamSegment(params) !== paramSegment) return null;

  return { scheme: PASSWORD_HASH_SCHEME, params, salt, hash };
}

/* -------------------------------------------------------------------------- */
/* Input validation and derivation                                            */
/* -------------------------------------------------------------------------- */

function isValidPasswordInput(password: unknown): password is string {
  return (
    typeof password === 'string' &&
    password.length > 0 &&
    Buffer.byteLength(password, 'utf8') <= MAX_PASSWORD_BYTES
  );
}

/**
 * Validates a password before hashing. Error messages never contain the
 * supplied value; they describe only the violated constraint.
 */
function assertHashablePassword(password: unknown): asserts password is string {
  if (typeof password !== 'string') {
    throw new TypeError('Password must be a string.');
  }
  if (password.length === 0) {
    throw new RangeError('Password must not be empty.');
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    throw new RangeError(
      `Password must not exceed ${MAX_PASSWORD_BYTES} UTF-8 bytes.`,
    );
  }
}

function scryptOptions(params: ScryptParams) {
  return {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: maxmemFor(params),
  };
}

function deriveKeySync(password: string, salt: Buffer, params: ScryptParams): Buffer {
  const passwordBytes = Buffer.from(password, 'utf8');
  try {
    return scryptSync(passwordBytes, salt, params.keyLength, scryptOptions(params));
  } finally {
    // Best-effort hygiene: wipe our private copy once the KDF has consumed it.
    passwordBytes.fill(0);
  }
}

function deriveKey(
  password: string,
  salt: Buffer,
  params: ScryptParams,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const passwordBytes = Buffer.from(password, 'utf8');
    scryptAsync(
      passwordBytes,
      salt,
      params.keyLength,
      scryptOptions(params),
      (error, derivedKey) => {
        passwordBytes.fill(0);
        if (error) reject(error);
        else resolve(derivedKey);
      },
    );
  });
}

function constantTimeEquals(left: Buffer, right: Buffer): boolean {
  // timingSafeEqual throws when lengths differ; the digest length is not a
  // secret (it is written as `l=` in the stored value), so an early length
  // check leaks nothing useful.
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/* -------------------------------------------------------------------------- */
/* Hashing                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Hashes a password with scrypt (async, does not block the event loop).
 *
 * A fresh random salt is drawn on every call; `overrides` lets callers raise
 * or, in tests, lower the work factor within `SCRYPT_BOUNDS`. Returns the
 * stored representation described at the top of this file. Throws `TypeError`
 * for non-string input and `RangeError` for an empty or over-long password,
 * without including the password in the error message.
 */
export async function hashPassword(
  password: string,
  overrides: Partial<ScryptParams> = {},
): Promise<string> {
  assertHashablePassword(password);
  const params = normalizeScryptParams(overrides);
  const salt = randomBytes(params.saltLength);
  const key = await deriveKey(password, salt, params);
  return formatPasswordHash(params, salt, key);
}

/** Synchronous counterpart of `hashPassword`; same format and validation. */
export function hashPasswordSync(
  password: string,
  overrides: Partial<ScryptParams> = {},
): string {
  assertHashablePassword(password);
  const params = normalizeScryptParams(overrides);
  const salt = randomBytes(params.saltLength);
  const key = deriveKeySync(password, salt, params);
  return formatPasswordHash(params, salt, key);
}

/* -------------------------------------------------------------------------- */
/* Verification                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Verifies a password against a stored hash using a constant-time comparison.
 *
 * Returns `false` (never throws) for a wrong password, a non-string or
 * empty/over-long password, or a stored value that is malformed, tampered or
 * outside the allowed work-factor bounds. Work factor and salt are read from
 * the stored value, so hashes created under older policies keep verifying.
 */
export async function verifyPassword(password: string, stored: unknown): Promise<boolean> {
  if (!isValidPasswordInput(password)) return false;
  const parsed = parsePasswordHash(stored);
  if (parsed === null) return false;
  try {
    const derived = await deriveKey(password, parsed.salt, parsed.params);
    return constantTimeEquals(derived, parsed.hash);
  } catch {
    return false;
  }
}

/** Synchronous counterpart of `verifyPassword`; same fail-closed semantics. */
export function verifyPasswordSync(password: string, stored: unknown): boolean {
  if (!isValidPasswordInput(password)) return false;
  const parsed = parsePasswordHash(stored);
  if (parsed === null) return false;
  try {
    const derived = deriveKeySync(password, parsed.salt, parsed.params);
    return constantTimeEquals(derived, parsed.hash);
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* Policy upgrades                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Reports whether a stored hash was produced with a weaker work factor than
 * `target` (which defaults to `DEFAULT_SCRYPT_PARAMS`).
 *
 * Returns `true` when the stored value cannot be parsed or when `target` is
 * invalid (fail safe: rehash), and when any of N, r, p or the derived key
 * length is below the target. A stored hash that is already stronger than the
 * target returns `false`, so raising and lowering the policy never forces a
 * downgrade. Salt length is not a strength parameter and is ignored.
 */
export function needsRehash(stored: unknown, target: Partial<ScryptParams> = {}): boolean {
  const parsed = parsePasswordHash(stored);
  if (parsed === null) return true;

  let desired: ScryptParams;
  try {
    desired = normalizeScryptParams(target);
  } catch {
    return true;
  }

  const current = parsed.params;
  return (
    current.N < desired.N ||
    current.r < desired.r ||
    current.p < desired.p ||
    current.keyLength < desired.keyLength
  );
}
