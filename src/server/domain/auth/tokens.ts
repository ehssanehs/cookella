/**
 * Single-use, expiring tokens for Cookella account verification and password
 * recovery, with a local outbox in place of an external mail transport.
 *
 * Security model:
 *  - A raw token is drawn from `randomBytes(32)` (256 bits) and returned to the
 *    caller exactly once, at issue time. Only its SHA-256 digest is stored in
 *    `auth_tokens.token_hash`, so reading the token table never yields a usable
 *    token.
 *  - Tokens are single-use: consumption stamps `consumed_at` inside a write
 *    transaction with `WHERE consumed_at IS NULL`, so a second use (or a race
 *    between two consumers) fails with `TokenAlreadyUsedError`.
 *  - Tokens expire at `expires_at` (UTC ISO-8601). Consumption at or after that
 *    instant fails with `TokenExpiredError`; an expired token is never silently
 *    accepted and stays unconsumed so the failure is reproducible and typed.
 *  - A token is bound to one purpose and one recipient. Presenting a recovery
 *    token where an account-verification token is required fails with
 *    `TokenPurposeMismatchError` without consuming the token.
 *  - Token material never appears in error messages or logs. This module has
 *    no logging statements at all.
 *
 * Local outbox:
 *  - Issuing a token writes exactly one row to `local_outbox` in the same
 *    transaction as the token row. The outbox row records the recipient, the
 *    message type (the token purpose), the token expiry, and the rendered
 *    message body. The body carries the raw token because the local outbox is
 *    the delivery point in this offline product; it is a development and
 *    single-tenant record, never an external transport. No mail transport or
 *    third-party delivery module is imported, configured, or referenced
 *    anywhere in this module.
 *  - `local_outbox.token_id` is UNIQUE, so the database itself enforces the
 *    one-token/one-record invariant.
 *
 * Password reset:
 *  - `completePasswordReset` consumes a recovery token, applies the already
 *    hashed new password (no plaintext accepted), and revokes every existing
 *    session for that account in one transaction. If applying the password or
 *    revoking sessions fails, the token consumption is rolled back as well.
 *
 * Storage:
 *  - The module owns three tables (`auth_tokens`, `local_outbox`,
 *    `auth_sessions`) and creates them with `CREATE TABLE IF NOT EXISTS` on
 *    first use, so it works against a fresh in-memory database in tests as
 *    well as the project's migrated SQLite file. It accepts any open
 *    `DatabaseSync` handle and never opens or closes connections itself.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { parsePasswordHash } from './passwords.ts';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

/** Token purposes supported by this module. */
export const TOKEN_PURPOSE = Object.freeze({
  ACCOUNT_VERIFICATION: 'account_verification',
  PASSWORD_RECOVERY: 'password_recovery',
} as const);

export type TokenPurpose = (typeof TOKEN_PURPOSE)[keyof typeof TOKEN_PURPOSE];

/** Every supported purpose, in stable order. */
export const TOKEN_PURPOSES: readonly TokenPurpose[] = Object.freeze([
  TOKEN_PURPOSE.ACCOUNT_VERIFICATION,
  TOKEN_PURPOSE.PASSWORD_RECOVERY,
]);

/** Default lifetimes: verification 24 hours, recovery 1 hour. */
export const DEFAULT_TOKEN_TTL_SECONDS: Readonly<Record<TokenPurpose, number>> =
  Object.freeze({
    account_verification: 24 * 60 * 60,
    password_recovery: 60 * 60,
  });

/** Entropy per raw token, in bytes. */
export const TOKEN_BYTES = 32;

/** Default session lifetime: 30 days. */
export const DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Longest accepted raw token text (base64url of 32 bytes is 43 chars). */
export const MAX_TOKEN_LENGTH = 512;

/** Longest accepted recipient address. */
export const MAX_RECIPIENT_LENGTH = 320;

/** Upper bound for any TTL handled by this module (one year). */
export const MAX_TTL_SECONDS = 366 * 24 * 60 * 60;

/** SQLite table names owned by this module. */
export const AUTH_TOKENS_TABLE = 'auth_tokens';
export const LOCAL_OUTBOX_TABLE = 'local_outbox';
export const AUTH_SESSIONS_TABLE = 'auth_sessions';

/** Status written on a freshly created local outbox record. */
export const OUTBOX_STATUS_PENDING = 'pending';

/** Revocation reason recorded when a password reset clears sessions. */
export const PASSWORD_RESET_SESSION_REASON = 'password_reset';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ${AUTH_TOKENS_TABLE} (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('account_verification', 'password_recovery')),
  recipient TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user_purpose
  ON ${AUTH_TOKENS_TABLE} (user_id, purpose);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_expires_at
  ON ${AUTH_TOKENS_TABLE} (expires_at);

CREATE TABLE IF NOT EXISTS ${LOCAL_OUTBOX_TABLE} (
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('account_verification', 'password_recovery')),
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_local_outbox_recipient
  ON ${LOCAL_OUTBOX_TABLE} (recipient);

CREATE TABLE IF NOT EXISTS ${AUTH_SESSIONS_TABLE} (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user
  ON ${AUTH_SESSIONS_TABLE} (user_id);
`.trim();

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type AuthTokenErrorCode =
  | 'TOKEN_NOT_FOUND'
  | 'TOKEN_ALREADY_USED'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_PURPOSE_MISMATCH';

/** Base class for every typed token failure raised by this module. */
export class AuthTokenError extends Error {
  readonly code: AuthTokenErrorCode;

  constructor(code: AuthTokenErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AuthTokenError';
    this.code = code;
  }
}

/** Type guard recognising any error thrown intentionally by token consumption. */
export function isAuthTokenError(value: unknown): value is AuthTokenError {
  return value instanceof AuthTokenError;
}

/** The supplied token text does not correspond to any issued token. */
export class TokenNotFoundError extends AuthTokenError {
  constructor() {
    super('TOKEN_NOT_FOUND', 'The supplied token is not recognised.');
    this.name = 'TokenNotFoundError';
  }
}

/** The token was already consumed; a token may be used only once. */
export class TokenAlreadyUsedError extends AuthTokenError {
  readonly consumedAt: string;

  constructor(consumedAt: string) {
    super('TOKEN_ALREADY_USED', 'The supplied token has already been used.');
    this.name = 'TokenAlreadyUsedError';
    this.consumedAt = consumedAt;
  }
}

/** The token has reached its expiry instant and can no longer be consumed. */
export class TokenExpiredError extends AuthTokenError {
  readonly expiresAt: string;

  constructor(expiresAt: string) {
    super('TOKEN_EXPIRED', 'The supplied token has expired.');
    this.name = 'TokenExpiredError';
    this.expiresAt = expiresAt;
  }
}

/** The token is real and unused, but was issued for a different purpose. */
export class TokenPurposeMismatchError extends AuthTokenError {
  readonly expected: TokenPurpose;
  readonly actual: TokenPurpose;

  constructor(params: { expected: TokenPurpose; actual: TokenPurpose }) {
    super(
      'TOKEN_PURPOSE_MISMATCH',
      'The supplied token is not valid for the requested purpose.',
    );
    this.name = 'TokenPurposeMismatchError';
    this.expected = params.expected;
    this.actual = params.actual;
  }
}

/* -------------------------------------------------------------------------- */
/* Public record shapes                                                       */
/* -------------------------------------------------------------------------- */

export interface OutboxMessage {
  readonly id: string;
  readonly tokenId: string;
  readonly userId: string;
  readonly recipient: string;
  readonly type: TokenPurpose;
  readonly subject: string;
  readonly body: string;
  readonly status: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly deliveredAt: string | null;
}

export interface IssuedToken {
  readonly id: string;
  readonly userId: string;
  readonly purpose: TokenPurpose;
  readonly recipient: string;
  /** Raw token, returned exactly once so the caller can deliver it. */
  readonly token: string;
  /** SHA-256 hex digest stored in the database. */
  readonly tokenHash: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly outbox: OutboxMessage;
}

export interface IssueTokenInput {
  readonly userId: string;
  readonly recipient: string;
  readonly purpose: TokenPurpose;
  readonly ttlSeconds?: number;
  readonly now?: () => Date;
}

export interface ConsumeTokenOptions {
  /** When supplied, the token must have been issued for this purpose. */
  readonly purpose?: TokenPurpose;
  readonly now?: () => Date;
}

export interface ConsumedToken {
  readonly id: string;
  readonly userId: string;
  readonly purpose: TokenPurpose;
  readonly recipient: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly consumedAt: string;
}

export interface CreateSessionInput {
  readonly userId: string;
  readonly ttlSeconds?: number;
  readonly now?: () => Date;
}

export interface SessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly revokedReason: string | null;
}

export interface CreatedSession extends SessionRecord {
  /** Raw session token, returned once; only its digest is stored. */
  readonly token: string;
}

export interface CompletePasswordResetInput {
  /** Raw password-recovery token presented by the user. */
  readonly token: string;
  /** Output of `hashPassword`/`hashPasswordSync`; plaintext is refused. */
  readonly newPasswordHash: string;
  readonly now?: () => Date;
  /**
   * Persists the new hash for the account. Invoked inside the same transaction
   * as token consumption and session revocation; throwing rolls everything back.
   */
  readonly applyPassword?: (userId: string, newPasswordHash: string) => void;
}

export interface PasswordResetResult {
  readonly userId: string;
  readonly tokenId: string;
  readonly consumedAt: string;
  readonly sessionsInvalidated: number;
}

/* -------------------------------------------------------------------------- */
/* Input validation and small helpers                                         */
/* -------------------------------------------------------------------------- */

const EMAIL_PATTERN = /^[^\s@\r\n]+@[^\s@\r\n]+$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

function assertDatabase(db: unknown): asserts db is DatabaseSync {
  if (
    db === null ||
    typeof db !== 'object' ||
    typeof (db as { exec?: unknown }).exec !== 'function' ||
    typeof (db as { prepare?: unknown }).prepare !== 'function'
  ) {
    throw new TypeError('A database handle from node:sqlite is required.');
  }
}

function resolveNow(now: unknown): Date {
  if (now === undefined) return new Date();
  if (typeof now !== 'function') {
    throw new TypeError('now must be a function returning a Date.');
  }
  const value = (now as () => unknown)();
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new TypeError('now must return a valid Date.');
  }
  return new Date(value.getTime());
}

function resolveTtlSeconds(value: unknown, fallback: number, label: string): number {
  const ttl = value === undefined ? fallback : value;
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || !Number.isInteger(ttl)) {
    throw new TypeError(`${label} must be a finite integer.`);
  }
  if (ttl <= 0) {
    throw new RangeError(`${label} must be positive.`);
  }
  if (ttl > MAX_TTL_SECONDS) {
    throw new RangeError(`${label} must not exceed ${MAX_TTL_SECONDS} seconds.`);
  }
  return ttl;
}

function assertUserId(userId: unknown): asserts userId is string {
  if (typeof userId !== 'string') {
    throw new TypeError('userId must be a string.');
  }
  if (userId.trim().length === 0) {
    throw new RangeError('userId must not be empty.');
  }
  if (userId.length > 200 || CONTROL_CHARACTER_PATTERN.test(userId)) {
    throw new RangeError('userId is malformed.');
  }
}

function normalizeRecipient(recipient: unknown): string {
  if (typeof recipient !== 'string') {
    throw new TypeError('recipient must be a string.');
  }
  const trimmed = recipient.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_RECIPIENT_LENGTH ||
    !EMAIL_PATTERN.test(trimmed)
  ) {
    throw new RangeError('recipient must be a single valid address.');
  }
  return trimmed;
}

function assertPurpose(purpose: unknown): asserts purpose is TokenPurpose {
  if (typeof purpose !== 'string' || !TOKEN_PURPOSES.includes(purpose as TokenPurpose)) {
    throw new RangeError(
      `purpose must be one of: ${TOKEN_PURPOSES.join(', ')}.`,
    );
  }
}

function assertRawToken(token: unknown): asserts token is string {
  if (typeof token !== 'string') {
    throw new TypeError('token must be a string.');
  }
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    throw new RangeError(
      `token must be between 1 and ${MAX_TOKEN_LENGTH} characters.`,
    );
  }
}

function assertOptionsObject(value: unknown, label: string): void {
  if (
    value !== undefined &&
    (value === null || typeof value !== 'object' || Array.isArray(value))
  ) {
    throw new TypeError(`${label} must be an object.`);
  }
}

function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function generateRawToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

/* -------------------------------------------------------------------------- */
/* Schema and transactions                                                    */
/* -------------------------------------------------------------------------- */

/** Creates the module's tables and indexes when absent. Safe to call repeatedly. */
export function ensureAuthTokenSchema(db: DatabaseSync): void {
  assertDatabase(db);
  db.exec(SCHEMA_SQL);
}

/**
 * Tracks connections on which this module currently holds a transaction, so
 * nested calls from `completePasswordReset` join the outer transaction instead
 * of attempting a second `BEGIN`.
 */
const activeTransactions = new WeakSet<object>();

function inTransaction(db: DatabaseSync): boolean {
  if (activeTransactions.has(db)) return true;
  return (db as unknown as { isTransaction?: boolean }).isTransaction === true;
}

/**
 * Runs `fn` inside a `BEGIN IMMEDIATE` transaction, or directly when a
 * transaction is already active on `db` (the outer owner is then responsible
 * for commit/rollback). Any thrown error rolls back the transaction and is
 * rethrown unchanged.
 */
function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (inTransaction(db)) return fn();

  db.exec('BEGIN IMMEDIATE');
  activeTransactions.add(db);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // SQLite may already have rolled back; the original error is what matters.
    }
    throw error;
  } finally {
    activeTransactions.delete(db);
  }
}

/* -------------------------------------------------------------------------- */
/* Row mapping                                                                */
/* -------------------------------------------------------------------------- */

interface TokenRow {
  id: string;
  userId: string;
  purpose: TokenPurpose;
  recipient: string;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
}

interface OutboxRow {
  id: string;
  tokenId: string;
  userId: string;
  recipient: string;
  type: TokenPurpose;
  subject: string;
  body: string;
  status: string;
  createdAt: string;
  expiresAt: string;
  deliveredAt: string | null;
}

interface SessionRow {
  id: string;
  userId: string;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

const TOKEN_COLUMNS = `
  id, user_id AS userId, purpose, recipient, token_hash AS tokenHash,
  created_at AS createdAt, expires_at AS expiresAt, consumed_at AS consumedAt
`;

const OUTBOX_COLUMNS = `
  id, token_id AS tokenId, user_id AS userId, recipient, type, subject, body,
  status, created_at AS createdAt, expires_at AS expiresAt,
  delivered_at AS deliveredAt
`;

const SESSION_COLUMNS = `
  id, user_id AS userId, token_hash AS tokenHash, created_at AS createdAt,
  expires_at AS expiresAt, revoked_at AS revokedAt,
  revoked_reason AS revokedReason
`;

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function mapOutboxRow(row: OutboxRow): OutboxMessage {
  return {
    id: String(row.id),
    tokenId: String(row.tokenId),
    userId: String(row.userId),
    recipient: String(row.recipient),
    type: row.type,
    subject: String(row.subject),
    body: String(row.body),
    status: String(row.status),
    createdAt: String(row.createdAt),
    expiresAt: String(row.expiresAt),
    deliveredAt: nullableString(row.deliveredAt),
  };
}

function mapSessionRow(row: SessionRow): SessionRecord {
  return {
    id: String(row.id),
    userId: String(row.userId),
    tokenHash: String(row.tokenHash),
    createdAt: String(row.createdAt),
    expiresAt: String(row.expiresAt),
    revokedAt: nullableString(row.revokedAt),
    revokedReason: nullableString(row.revokedReason),
  };
}

/* -------------------------------------------------------------------------- */
/* Outbox content                                                             */
/* -------------------------------------------------------------------------- */

function outboxSubjectFor(purpose: TokenPurpose): string {
  return purpose === TOKEN_PURPOSE.ACCOUNT_VERIFICATION
    ? 'Verify your Cookella account'
    : 'Reset your Cookella password';
}

function outboxBodyFor(purpose: TokenPurpose, rawToken: string, expiresAt: string): string {
  const action =
    purpose === TOKEN_PURPOSE.ACCOUNT_VERIFICATION
      ? 'verify your Cookella account'
      : 'reset your Cookella password';
  return [
    'Hello,',
    '',
    `Use this single-use code to ${action}: ${rawToken}`,
    '',
    `This code expires at ${expiresAt}.`,
    'If you did not request this, you can ignore this message.',
    '',
  ].join('\n');
}

/* -------------------------------------------------------------------------- */
/* Issuing tokens                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Issues a single-use token for `purpose` to `recipient` on behalf of `userId`
 * and writes exactly one local outbox record describing the message.
 *
 * The raw token is returned once; it is never stored in `auth_tokens` (only
 * its SHA-256 digest is). The token insert and the outbox insert share one
 * transaction, so either both exist or neither does.
 */
export function issueToken(db: DatabaseSync, input: IssueTokenInput): IssuedToken {
  assertDatabase(db);
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('issueToken input must be an object.');
  }

  const { userId, recipient, purpose } = input;
  assertUserId(userId);
  assertPurpose(purpose);
  const normalizedRecipient = normalizeRecipient(recipient);
  const ttlSeconds = resolveTtlSeconds(
    input.ttlSeconds,
    DEFAULT_TOKEN_TTL_SECONDS[purpose],
    'ttlSeconds',
  );
  const now = resolveNow(input.now);
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

  ensureAuthTokenSchema(db);

  const id = randomUUID();
  const outboxId = randomUUID();
  const rawToken = generateRawToken();
  const tokenHash = hashToken(rawToken);
  const subject = outboxSubjectFor(purpose);
  const body = outboxBodyFor(purpose, rawToken, expiresAt);

  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO ${AUTH_TOKENS_TABLE}
         (id, user_id, purpose, recipient, token_hash, created_at, expires_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(id, userId, purpose, normalizedRecipient, tokenHash, createdAt, expiresAt);

    db.prepare(
      `INSERT INTO ${LOCAL_OUTBOX_TABLE}
         (id, token_id, user_id, recipient, type, subject, body, status,
          created_at, expires_at, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(
      outboxId,
      id,
      userId,
      normalizedRecipient,
      purpose,
      subject,
      body,
      OUTBOX_STATUS_PENDING,
      createdAt,
      expiresAt,
    );
  });

  return {
    id,
    userId,
    purpose,
    recipient: normalizedRecipient,
    token: rawToken,
    tokenHash,
    createdAt,
    expiresAt,
    outbox: {
      id: outboxId,
      tokenId: id,
      userId,
      recipient: normalizedRecipient,
      type: purpose,
      subject,
      body,
      status: OUTBOX_STATUS_PENDING,
      createdAt,
      expiresAt,
      deliveredAt: null,
    },
  };
}

export type IssueTokenRequest = Omit<IssueTokenInput, 'purpose'>;

/** Issues an account-verification token. */
export function issueVerificationToken(
  db: DatabaseSync,
  input: IssueTokenRequest,
): IssuedToken {
  return issueToken(db, { ...input, purpose: TOKEN_PURPOSE.ACCOUNT_VERIFICATION });
}

/** Issues a password-recovery token. */
export function issuePasswordRecoveryToken(
  db: DatabaseSync,
  input: IssueTokenRequest,
): IssuedToken {
  return issueToken(db, { ...input, purpose: TOKEN_PURPOSE.PASSWORD_RECOVERY });
}

/* -------------------------------------------------------------------------- */
/* Consuming tokens                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Consumes a token exactly once.
 *
 * Failure precedence (all typed, none consume the token):
 *  - unknown token text        -> `TokenNotFoundError`
 *  - already consumed          -> `TokenAlreadyUsedError`
 *  - now >= expiry             -> `TokenExpiredError`
 *  - purpose does not match    -> `TokenPurposeMismatchError`
 *
 * On success the row is stamped `consumed_at` within the transaction and the
 * consumed token record is returned.
 */
export function consumeToken(
  db: DatabaseSync,
  rawToken: string,
  options: ConsumeTokenOptions = {},
): ConsumedToken {
  assertDatabase(db);
  assertRawToken(rawToken);
  assertOptionsObject(options, 'options');
  if (options.purpose !== undefined) assertPurpose(options.purpose);
  const now = resolveNow(options.now);

  ensureAuthTokenSchema(db);

  const tokenHash = hashToken(rawToken);

  return withTransaction(db, () => {
    const row = db
      .prepare(`SELECT ${TOKEN_COLUMNS} FROM ${AUTH_TOKENS_TABLE} WHERE token_hash = ?`)
      .get(tokenHash) as TokenRow | undefined;

    if (row === undefined) {
      throw new TokenNotFoundError();
    }

    if (row.consumedAt !== null) {
      throw new TokenAlreadyUsedError(String(row.consumedAt));
    }

    const expiresAtText = String(row.expiresAt);
    const expiresAtMs = Date.parse(expiresAtText);
    if (!Number.isFinite(expiresAtMs) || now.getTime() >= expiresAtMs) {
      throw new TokenExpiredError(expiresAtText);
    }

    if (options.purpose !== undefined && row.purpose !== options.purpose) {
      throw new TokenPurposeMismatchError({
        expected: options.purpose,
        actual: row.purpose,
      });
    }

    const consumedAt = now.toISOString();
    const result = db
      .prepare(
        `UPDATE ${AUTH_TOKENS_TABLE}
            SET consumed_at = ?
          WHERE id = ? AND consumed_at IS NULL`,
      )
      .run(consumedAt, String(row.id));

    if (Number(result.changes) !== 1) {
      throw new TokenAlreadyUsedError(consumedAt);
    }

    return {
      id: String(row.id),
      userId: String(row.userId),
      purpose: row.purpose,
      recipient: String(row.recipient),
      createdAt: String(row.createdAt),
      expiresAt: expiresAtText,
      consumedAt,
    };
  });
}

/** Convenience wrapper: consumes a token only if it is an account-verification token. */
export function consumeVerificationToken(
  db: DatabaseSync,
  rawToken: string,
  options: Omit<ConsumeTokenOptions, 'purpose'> = {},
): ConsumedToken {
  return consumeToken(db, rawToken, {
    ...options,
    purpose: TOKEN_PURPOSE.ACCOUNT_VERIFICATION,
  });
}

/* -------------------------------------------------------------------------- */
/* Local outbox reads                                                         */
/* -------------------------------------------------------------------------- */

export interface OutboxFilter {
  readonly recipient?: string;
  readonly type?: TokenPurpose;
  readonly tokenId?: string;
  readonly userId?: string;
}

/** Lists local outbox records in insertion order, optionally filtered. */
export function listOutboxMessages(
  db: DatabaseSync,
  filter: OutboxFilter = {},
): OutboxMessage[] {
  assertDatabase(db);
  assertOptionsObject(filter, 'filter');
  if (filter.type !== undefined) assertPurpose(filter.type);

  ensureAuthTokenSchema(db);

  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.recipient !== undefined) {
    clauses.push('recipient = ?');
    params.push(filter.recipient);
  }
  if (filter.type !== undefined) {
    clauses.push('type = ?');
    params.push(filter.type);
  }
  if (filter.tokenId !== undefined) {
    clauses.push('token_id = ?');
    params.push(filter.tokenId);
  }
  if (filter.userId !== undefined) {
    clauses.push('user_id = ?');
    params.push(filter.userId);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT ${OUTBOX_COLUMNS} FROM ${LOCAL_OUTBOX_TABLE} ${where} ORDER BY rowid ASC`,
    )
    .all(...params) as unknown as OutboxRow[];

  return rows.map(mapOutboxRow);
}

/** Returns the single outbox record written for a token id, or null. */
export function getOutboxMessageForToken(
  db: DatabaseSync,
  tokenId: string,
): OutboxMessage | null {
  assertDatabase(db);
  if (typeof tokenId !== 'string' || tokenId.length === 0) {
    throw new TypeError('tokenId must be a non-empty string.');
  }
  ensureAuthTokenSchema(db);
  const row = db
    .prepare(`SELECT ${OUTBOX_COLUMNS} FROM ${LOCAL_OUTBOX_TABLE} WHERE token_id = ?`)
    .get(tokenId) as OutboxRow | undefined;
  return row === undefined ? null : mapOutboxRow(row);
}

/* -------------------------------------------------------------------------- */
/* Sessions                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Creates a session for `userId`. Only the SHA-256 digest of the session token
 * is stored; the raw token is returned once. Sessions exist here so that a
 * completed password reset can revoke every active session atomically.
 */
export function createSession(
  db: DatabaseSync,
  input: CreateSessionInput,
): CreatedSession {
  assertDatabase(db);
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('createSession input must be an object.');
  }
  assertUserId(input.userId);
  const ttlSeconds = resolveTtlSeconds(
    input.ttlSeconds,
    DEFAULT_SESSION_TTL_SECONDS,
    'ttlSeconds',
  );
  const now = resolveNow(input.now);
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

  ensureAuthTokenSchema(db);

  const id = randomUUID();
  const token = generateRawToken();
  const tokenHash = hashToken(token);

  db.prepare(
    `INSERT INTO ${AUTH_SESSIONS_TABLE}
       (id, user_id, token_hash, created_at, expires_at, revoked_at, revoked_reason)
     VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(id, input.userId, tokenHash, createdAt, expiresAt);

  return {
    id,
    userId: input.userId,
    tokenHash,
    token,
    createdAt,
    expiresAt,
    revokedAt: null,
    revokedReason: null,
  };
}

/** Looks up a session by id. */
export function getSessionById(db: DatabaseSync, id: string): SessionRecord | null {
  assertDatabase(db);
  if (typeof id !== 'string' || id.length === 0) {
    throw new TypeError('session id must be a non-empty string.');
  }
  ensureAuthTokenSchema(db);
  const row = db
    .prepare(`SELECT ${SESSION_COLUMNS} FROM ${AUTH_SESSIONS_TABLE} WHERE id = ?`)
    .get(id) as SessionRow | undefined;
  return row === undefined ? null : mapSessionRow(row);
}

/** Lists every session for a user in creation order (active and revoked). */
export function listSessionsForUser(db: DatabaseSync, userId: string): SessionRecord[] {
  assertDatabase(db);
  assertUserId(userId);
  ensureAuthTokenSchema(db);
  const rows = db
    .prepare(
      `SELECT ${SESSION_COLUMNS} FROM ${AUTH_SESSIONS_TABLE}
        WHERE user_id = ? ORDER BY rowid ASC`,
    )
    .all(userId) as unknown as SessionRow[];
  return rows.map(mapSessionRow);
}

/**
 * Returns the session behind a raw session token when it is currently usable
 * (not revoked and not expired); otherwise null. Never consumes the session.
 */
export function verifySession(
  db: DatabaseSync,
  rawSessionToken: string,
  options: { now?: () => Date } = {},
): SessionRecord | null {
  assertDatabase(db);
  assertRawToken(rawSessionToken);
  assertOptionsObject(options, 'options');
  const now = resolveNow(options.now);
  ensureAuthTokenSchema(db);

  const row = db
    .prepare(
      `SELECT ${SESSION_COLUMNS} FROM ${AUTH_SESSIONS_TABLE} WHERE token_hash = ?`,
    )
    .get(hashToken(rawSessionToken)) as SessionRow | undefined;
  if (row === undefined) return null;
  if (row.revokedAt !== null) return null;
  const expiresAtMs = Date.parse(String(row.expiresAt));
  if (!Number.isFinite(expiresAtMs) || now.getTime() >= expiresAtMs) return null;
  return mapSessionRow(row);
}

/** Boolean convenience wrapper around `verifySession`. */
export function isSessionActive(
  db: DatabaseSync,
  rawSessionToken: string,
  options: { now?: () => Date } = {},
): boolean {
  return verifySession(db, rawSessionToken, options) !== null;
}

/**
 * Revokes every not-yet-revoked session for `userId`, returning how many rows
 * changed. Runs inside the caller's transaction when one is active.
 */
export function invalidateSessionsForUser(
  db: DatabaseSync,
  userId: string,
  options: { now?: () => Date; reason?: string } = {},
): number {
  assertDatabase(db);
  assertUserId(userId);
  assertOptionsObject(options, 'options');
  const now = resolveNow(options.now);
  const reason = options.reason ?? PASSWORD_RESET_SESSION_REASON;
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    throw new TypeError('reason must be a non-empty string.');
  }
  ensureAuthTokenSchema(db);

  return withTransaction(db, () => {
    const result = db
      .prepare(
        `UPDATE ${AUTH_SESSIONS_TABLE}
            SET revoked_at = ?, revoked_reason = ?
          WHERE user_id = ? AND revoked_at IS NULL`,
      )
      .run(now.toISOString(), reason, userId);
    return Number(result.changes);
  });
}

/* -------------------------------------------------------------------------- */
/* Password reset completion                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Completes a password reset with a recovery token.
 *
 * In one transaction:
 *  1. consumes the recovery token (single-use, expiry and purpose enforced);
 *  2. invokes `applyPassword(userId, newPasswordHash)` when supplied, so
 *     the account store writes the already-hashed password;
 *  3. revokes every existing session for that account.
 *
 * `newPasswordHash` must be a valid stored scrypt hash from the password
 * module; plaintext or malformed values are refused before any state changes.
 * If `applyPassword` throws, the token stays unconsumed and sessions stay
 * active. A second call with the same token fails with `TokenAlreadyUsedError`.
 */
export function completePasswordReset(
  db: DatabaseSync,
  input: CompletePasswordResetInput,
): PasswordResetResult {
  assertDatabase(db);
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('completePasswordReset input must be an object.');
  }

  const { token, newPasswordHash, applyPassword } = input;
  assertRawToken(token);

  if (typeof newPasswordHash !== 'string' || newPasswordHash.length === 0) {
    throw new TypeError('newPasswordHash must be a non-empty string.');
  }
  if (parsePasswordHash(newPasswordHash) === null) {
    throw new TypeError(
      'newPasswordHash must be a valid stored password hash produced by the password module.',
    );
  }
  if (applyPassword !== undefined && typeof applyPassword !== 'function') {
    throw new TypeError('applyPassword must be a function when supplied.');
  }

  const now = resolveNow(input.now);
  const clock = () => now;

  ensureAuthTokenSchema(db);

  return withTransaction(db, () => {
    const consumed = consumeToken(db, token, {
      purpose: TOKEN_PURPOSE.PASSWORD_RECOVERY,
      now: clock,
    });

    if (applyPassword !== undefined) {
      applyPassword(consumed.userId, newPasswordHash);
    }

    const sessionsInvalidated = invalidateSessionsForUser(db, consumed.userId, {
      now: clock,
      reason: PASSWORD_RESET_SESSION_REASON,
    });

    return {
      userId: consumed.userId,
      tokenId: consumed.id,
      consumedAt: consumed.consumedAt,
      sessionsInvalidated,
    };
  });
}
