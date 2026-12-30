/**
 * Server-side sessions and shared authorization guards for Cookella.
 *
 * This module is the single owner of the `sessions` table declared by
 * migration 0001: it issues opaque session tokens, validates them with typed
 * failures, rotates them, and invalidates them on logout. Pages and route
 * handlers use the same cookie helpers and guards so authentication and
 * authorization decisions cannot drift between surfaces.
 *
 * Security model
 * --------------
 *  - A raw session token is 32 bytes drawn from `randomBytes` (256 bits of
 *    CSPRNG entropy), encoded as 43 characters of unpadded base64url. It is
 *    never derived from a user id, e-mail address, timestamp or any other
 *    user data: two sessions created for the same account in the same
 *    millisecond still receive unrelated tokens.
 *  - Only the SHA-256 hex digest of the token is stored in
 *    `sessions.token_hash`. The raw value is returned exactly once (at login,
 *    session creation or rotation) so the caller can set the cookie. Reading
 *    the table never yields a usable credential.
 *  - Tokens expire at `sessions.expires_at` (UTC ISO-8601). Validation at or
 *    after that instant fails with `SessionExpiredError`; an expired row is
 *    never silently accepted.
 *  - Rotation replaces the stored digest in place and extends expiry. The
 *    previous token stops resolving in the same statement that publishes the
 *    new one, so a stolen pre-rotation token cannot be replayed.
 *  - Logout stamps `sessions.revoked_at`. Every later validation of that
 *    token fails with `SessionRevokedError`; logout itself is idempotent and
 *    does not reveal whether an arbitrary token existed.
 *  - The cookie carrying the token is `HttpOnly`, `SameSite=Lax`, `Secure`
 *    and scoped to `Path=/` by default. Attributes are configurable so local
 *    HTTP development can opt out of `Secure` explicitly.
 *  - Raw tokens, password hashes and passwords never appear in error messages
 *    or logs. This module performs no logging at all.
 *
 * Schema
 * ------
 * `ensureSessionSchema` creates the canonical `sessions` table with
 * `CREATE TABLE IF NOT EXISTS`, matching migration 0001. Accounts come from
 * the `users` table created by that migration; this module never creates or
 * alters `users`. Every function that touches sessions accepts any open
 * `DatabaseSync` handle and never opens or closes connections itself.
 *
 * Authorization
 * -------------
 *  - `validateSession` returns the authenticated user with their role, which
 *    the guards consume directly (`requireRole`, `requireAdmin`,
 *    `requirePermission`). Permission decisions delegate to the admin
 *    permission matrix in `../admin/permissions.ts`, so there is exactly one
 *    role-to-permission table in the product. Unknown roles have no
 *    permissions, and unauthenticated callers fail with `UnauthenticatedError`
 *    (401) while authenticated callers without the right fail with
 *    `ForbiddenError` (403).
 *  - `requireOwnership` / `requireOwnershipOf` restrict private resources
 *    (notes, collections, shopping lists, drafts, AI jobs, ...) to their
 *    owner. They fail closed: a resource without an owner is denied, and a
 *    public/shared resource is only reachable through the caller opting in
 *    with `{ allowPublic: true }`.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  hasAdminPermission,
  isAdminPermission,
  type AdminPermission,
  type AdminRole,
} from '../admin/permissions.ts';
import { MAX_PASSWORD_BYTES, verifyPasswordSync } from './passwords.ts';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

/** Name of the cookie carrying the raw session token. */
export const SESSION_COOKIE_NAME = 'cookella_session';

/** Cookie path scope for the session cookie. */
export const SESSION_COOKIE_PATH = '/';

/** SameSite policy for the session cookie. */
export const SESSION_COOKIE_SAME_SITE = 'Lax' as const;

/** Default session lifetime: 30 days, matching the product's "remember me". */
export const DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Upper bound for any session TTL handled by this module (one year). */
export const MAX_SESSION_TTL_SECONDS = 366 * 24 * 60 * 60;

/** Entropy per raw session token, in bytes (256 bits). */
export const SESSION_TOKEN_BYTES = 32;

/** Length of the unpadded base64url encoding of 32 bytes. */
export const SESSION_TOKEN_LENGTH = 43;

/** Canonical shape of a freshly issued session token. */
export const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** SQLite table owned by this module (created by migration 0001). */
export const SESSIONS_TABLE = 'sessions';

/** Longest accepted e-mail address when logging in. */
export const MAX_EMAIL_LENGTH = 320;

/** Longest accepted client IP address text. */
export const MAX_IP_ADDRESS_LENGTH = 64;

/** Longest accepted User-Agent text. */
export const MAX_USER_AGENT_LENGTH = 512;

/** Longest accepted raw token passed to any function in this module. */
export const MAX_TOKEN_INPUT_LENGTH = 512;

/** Longest accepted cookie path or domain attribute. */
export const MAX_COOKIE_ATTRIBUTE_LENGTH = 256;

/** Largest accepted Max-Age (ten years) for a serialized cookie. */
export const MAX_COOKIE_MAX_AGE_SECONDS = 10 * 366 * 24 * 60 * 60;

/**
 * A valid stored scrypt hash of a value that is not any real password. It is
 * verified against when an e-mail address is unknown, so a failed login for a
 * missing account performs the same key derivation as a wrong password and
 * does not reveal account existence through response timing.
 */
const DUMMY_PASSWORD_HASH =
  'scrypt$N=16384,r=8,p=1,l=64$xHhTXfGEfy9vMdDmMSzspA$AW_bA0lVrnzOqLeju3P2_jDy2QOw1QWJKADKztXr4whfbBCW9qSssWxBnkoPz76pLRePNDx3Is28J_--Wbn1fA';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ${SESSIONS_TABLE} (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  ip_address TEXT,
  user_agent TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON ${SESSIONS_TABLE} (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON ${SESSIONS_TABLE} (expires_at);
`.trim();

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type SessionErrorCode =
  | 'SESSION_MISSING'
  | 'SESSION_TOKEN_MALFORMED'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_EXPIRED'
  | 'SESSION_REVOKED'
  | 'SESSION_USER_NOT_FOUND'
  | 'INVALID_CREDENTIALS'
  | 'ACCOUNT_DISABLED';

/** Base class for every typed session failure raised by this module. */
export class SessionError extends Error {
  readonly code: SessionErrorCode;
  readonly status: number;

  constructor(
    code: SessionErrorCode,
    message: string,
    status: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SessionError';
    this.code = code;
    this.status = status;
  }
}

/** Type guard recognising any session error raised intentionally here. */
export function isSessionError(value: unknown): value is SessionError {
  return value instanceof SessionError;
}

/** No session token was supplied at all. */
export class SessionMissingError extends SessionError {
  constructor(message = 'A session token is required.') {
    super('SESSION_MISSING', message, 401);
    this.name = 'SessionMissingError';
  }
}

/** The supplied token text cannot be a token issued by this module. */
export class SessionTokenFormatError extends SessionError {
  constructor(message = 'The session token is malformed.') {
    super('SESSION_TOKEN_MALFORMED', message, 401);
    this.name = 'SessionTokenFormatError';
  }
}

/** The token is well-formed but does not correspond to any session row. */
export class SessionNotFoundError extends SessionError {
  constructor(message = 'The session is not recognised.') {
    super('SESSION_NOT_FOUND', message, 401);
    this.name = 'SessionNotFoundError';
  }
}

/** The session has reached its expiry instant and can no longer be used. */
export class SessionExpiredError extends SessionError {
  readonly expiresAt: string;

  constructor(expiresAt: string) {
    super('SESSION_EXPIRED', 'The session has expired.', 401);
    this.name = 'SessionExpiredError';
    this.expiresAt = expiresAt;
  }
}

/** The session was invalidated (logout, password reset, administrative action). */
export class SessionRevokedError extends SessionError {
  readonly revokedAt: string;

  constructor(revokedAt: string) {
    super('SESSION_REVOKED', 'The session has been revoked.', 401);
    this.name = 'SessionRevokedError';
    this.revokedAt = revokedAt;
  }
}

/** A session references an account that no longer exists. */
export class SessionUserNotFoundError extends SessionError {
  constructor(userId: number) {
    super('SESSION_USER_NOT_FOUND', `User ${userId} does not exist.`, 404);
    this.name = 'SessionUserNotFoundError';
  }
}

/** E-mail/password combination did not authenticate. Intentionally generic. */
export class InvalidCredentialsError extends SessionError {
  constructor() {
    super('INVALID_CREDENTIALS', 'The e-mail address or password is incorrect.', 401);
    this.name = 'InvalidCredentialsError';
  }
}

/** The account exists and authenticated, but is not in the active state. */
export class AccountDisabledError extends SessionError {
  constructor() {
    super('ACCOUNT_DISABLED', 'This account is not active.', 403);
    this.name = 'AccountDisabledError';
  }
}

export type AuthorizationErrorCode =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'OWNERSHIP_DENIED';

/** Base class for authorization failures raised by the guards. */
export class AuthorizationError extends Error {
  readonly code: AuthorizationErrorCode;
  readonly status: number;

  constructor(
    code: AuthorizationErrorCode,
    message: string,
    status: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'AuthorizationError';
    this.code = code;
    this.status = status;
  }
}

/** Type guard recognising any authorization error raised by the guards. */
export function isAuthorizationError(value: unknown): value is AuthorizationError {
  return value instanceof AuthorizationError;
}

/** No authenticated (active) actor was supplied. */
export class UnauthenticatedError extends AuthorizationError {
  constructor(message = 'Authentication is required for this action.') {
    super('UNAUTHENTICATED', message, 401);
    this.name = 'UnauthenticatedError';
  }
}

/** The actor is authenticated but their role lacks the required right. */
export class ForbiddenError extends AuthorizationError {
  constructor(message = 'You are not allowed to perform this action.') {
    super('FORBIDDEN', message, 403);
    this.name = 'ForbiddenError';
  }
}

/** The actor does not own the private resource they attempted to access. */
export class OwnershipError extends AuthorizationError {
  constructor(message = 'You do not have access to this resource.') {
    super('OWNERSHIP_DENIED', message, 403);
    this.name = 'OwnershipError';
  }
}

/* -------------------------------------------------------------------------- */
/* Public record shapes                                                       */
/* -------------------------------------------------------------------------- */

/** Authenticated account information attached to a validated session. */
export interface SessionUser {
  readonly id: number;
  readonly email: string;
  readonly displayName: string;
  readonly role: AdminRole;
  readonly status: string;
  readonly preferredLanguage: string;
}

/** The session row itself, without any credential material. */
export interface SessionInfo {
  readonly id: number;
  readonly userId: number;
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** Result of creating a session or logging in: the raw token is returned once. */
export interface CreatedSession extends SessionInfo {
  readonly token: string;
}

/** Result of a successful login. */
export interface LoginResult {
  readonly session: CreatedSession;
  readonly user: SessionUser;
}

/** Result of rotating a session: same row, new token and expiry. */
export interface RotatedSession {
  readonly session: SessionInfo;
  readonly token: string;
}

/** A validated session together with its account. */
export interface AuthenticatedSession {
  readonly session: SessionInfo;
  readonly user: SessionUser;
}

export interface CreateSessionInput {
  readonly userId: number;
  readonly ttlSeconds?: number;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly now?: () => Date;
}

export interface LoginInput {
  readonly email: string;
  readonly password: string;
  readonly ttlSeconds?: number;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly now?: () => Date;
}

export interface SessionValidationOptions {
  readonly now?: () => Date;
}

export interface RotateSessionOptions extends SessionValidationOptions {
  readonly ttlSeconds?: number;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
}

export interface LogoutOptions extends SessionValidationOptions {}

export interface LogoutResult {
  /** True only when this call transitioned an existing active session to revoked. */
  readonly revoked: boolean;
  readonly sessionId: number | null;
  readonly revokedAt: string | null;
}

export interface LogoutAllResult {
  readonly revokedCount: number;
  readonly revokedAt: string;
}

/* -------------------------------------------------------------------------- */
/* Input validation and small helpers                                         */
/* -------------------------------------------------------------------------- */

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

function resolveTtlSeconds(value: unknown, fallback: number): number {
  const ttl = value === undefined ? fallback : value;
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || !Number.isInteger(ttl)) {
    throw new TypeError('ttlSeconds must be a finite integer.');
  }
  if (ttl <= 0) {
    throw new RangeError('ttlSeconds must be positive.');
  }
  if (ttl > MAX_SESSION_TTL_SECONDS) {
    throw new RangeError(
      `ttlSeconds must not exceed ${MAX_SESSION_TTL_SECONDS} seconds.`,
    );
  }
  return ttl;
}

function assertOptionsObject(value: unknown, label: string): void {
  if (
    value !== null &&
    (typeof value !== 'object' || Array.isArray(value))
  ) {
    throw new TypeError(`${label} must be an object.`);
  }
  if (value === null) {
    throw new TypeError(`${label} must be an object.`);
  }
}

function assertUserId(userId: unknown): asserts userId is number {
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0) {
    throw new TypeError('userId must be a positive integer.');
  }
}

function optionalText(value: unknown, label: string, maxLength: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string when supplied.`);
  }
  if (value.length > maxLength) {
    throw new RangeError(`${label} must not exceed ${maxLength} characters.`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new RangeError(`${label} must not contain control characters.`);
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function hashSessionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function generateSessionToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
}

/* -------------------------------------------------------------------------- */
/* Token shape                                                                */
/* -------------------------------------------------------------------------- */

/**
 * True when `value` has the exact shape of a session token issued by this
 * module: 43 unpadded base64url characters, encoding 32 random bytes.
 */
export function isSessionToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === SESSION_TOKEN_LENGTH &&
    SESSION_TOKEN_PATTERN.test(value)
  );
}

/**
 * Asserts that `value` is a canonical session token. Throws
 * `SessionTokenFormatError` otherwise (never echoes the supplied value).
 */
export function assertSessionToken(value: unknown): asserts value is string {
  if (!isSessionToken(value)) {
    throw new SessionTokenFormatError();
  }
}

/* -------------------------------------------------------------------------- */
/* Schema and transactions                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Creates the canonical `sessions` table and its indexes when absent. Safe to
 * call repeatedly; the `users` table is owned by migration 0001 and must
 * already exist.
 */
export function ensureSessionSchema(db: DatabaseSync): void {
  assertDatabase(db);
  db.exec(SCHEMA_SQL);
}

/**
 * Tracks connections on which this module currently holds a transaction so
 * nested calls (for example `login` -> `createSession`) join the outer
 * transaction instead of issuing a second `BEGIN`.
 */
const activeTransactions = new WeakSet<object>();

function inTransaction(db: DatabaseSync): boolean {
  if (activeTransactions.has(db)) return true;
  return (db as unknown as { isTransaction?: boolean }).isTransaction === true;
}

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

interface UserRow {
  id: number;
  email: string;
  displayName: string;
  role: string;
  status: string;
  preferredLanguage: string;
}

interface LoginUserRow extends UserRow {
  passwordHash: string;
}

interface SessionLookupRow {
  sessionId: number;
  sessionUserId: number;
  sessionCreatedAt: string;
  sessionExpiresAt: string;
  sessionRevokedAt: string | null;
  userId: number;
  email: string;
  displayName: string;
  role: string;
  status: string;
  preferredLanguage: string;
}

interface SessionStateRow {
  id: number;
  revokedAt: string | null;
}

const USER_COLUMNS = `
  id, email, display_name AS displayName, role, status,
  preferred_language AS preferredLanguage
`;

const SESSION_LOOKUP_COLUMNS = `
  s.id AS sessionId, s.user_id AS sessionUserId, s.created_at AS sessionCreatedAt,
  s.expires_at AS sessionExpiresAt, s.revoked_at AS sessionRevokedAt,
  u.id AS userId, u.email AS email, u.display_name AS displayName,
  u.role AS role, u.status AS status, u.preferred_language AS preferredLanguage
`;

function mapUserRow(row: UserRow): SessionUser {
  return {
    id: Number(row.id),
    email: String(row.email),
    displayName: String(row.displayName),
    role: String(row.role) as AdminRole,
    status: String(row.status),
    preferredLanguage: String(row.preferredLanguage),
  };
}

function mapSessionInfo(row: SessionLookupRow): SessionInfo {
  return {
    id: Number(row.sessionId),
    userId: Number(row.sessionUserId),
    createdAt: String(row.sessionCreatedAt),
    expiresAt: String(row.sessionExpiresAt),
  };
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/* -------------------------------------------------------------------------- */
/* Session lifecycle                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Creates a new session for an existing active account.
 *
 * The raw token is drawn from the CSPRNG, returned once in the result, and
 * only its SHA-256 digest is stored. Throws `SessionUserNotFoundError` when
 * the account does not exist and `AccountDisabledError` when it is not
 * `active`; no row is written in either case.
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
  const ttlSeconds = resolveTtlSeconds(input.ttlSeconds, DEFAULT_SESSION_TTL_SECONDS);
  const now = resolveNow(input.now);
  const ipAddress = optionalText(input.ipAddress, 'ipAddress', MAX_IP_ADDRESS_LENGTH);
  const userAgent = optionalText(input.userAgent, 'userAgent', MAX_USER_AGENT_LENGTH);

  ensureSessionSchema(db);

  const userRow = db
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`)
    .get(input.userId) as UserRow | undefined;
  if (userRow === undefined) {
    throw new SessionUserNotFoundError(input.userId);
  }
  if (String(userRow.status) !== 'active') {
    throw new AccountDisabledError();
  }

  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);

  const result = db
    .prepare(
      `INSERT INTO ${SESSIONS_TABLE}
         (user_id, token_hash, ip_address, user_agent, expires_at, revoked_at, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(input.userId, tokenHash, ipAddress, userAgent, expiresAt, createdAt);

  return {
    id: Number(result.lastInsertRowid),
    userId: input.userId,
    token,
    createdAt,
    expiresAt,
  };
}

/**
 * Authenticates an e-mail/password pair and opens a session.
 *
 * Failure behaviour:
 *  - unknown address or wrong password -> `InvalidCredentialsError` (the same
 *    generic error and comparable work in both cases, so account existence is
 *    not disclosed);
 *  - correct password on a suspended/deleted/pending account ->
 *    `AccountDisabledError`, with no session row created.
 *
 * On success `users.last_login_at` is updated and the session insert happens
 * in the same transaction, so either both are recorded or neither is.
 */
export function login(db: DatabaseSync, input: LoginInput): LoginResult {
  assertDatabase(db);
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('login input must be an object.');
  }
  const { email, password } = input;
  if (typeof email !== 'string' || typeof password !== 'string') {
    throw new TypeError('email and password must be strings.');
  }

  const normalizedEmail = email.trim().toLowerCase();
  if (
    normalizedEmail.length === 0 ||
    normalizedEmail.length > MAX_EMAIL_LENGTH ||
    password.length === 0 ||
    Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES ||
    /[\u0000-\u001f\u007f]/.test(normalizedEmail)
  ) {
    throw new InvalidCredentialsError();
  }

  const now = resolveNow(input.now);
  const clock = () => now;
  const ttlSeconds = resolveTtlSeconds(input.ttlSeconds, DEFAULT_SESSION_TTL_SECONDS);
  const ipAddress = optionalText(input.ipAddress, 'ipAddress', MAX_IP_ADDRESS_LENGTH);
  const userAgent = optionalText(input.userAgent, 'userAgent', MAX_USER_AGENT_LENGTH);

  ensureSessionSchema(db);

  const row = db
    .prepare(
      `SELECT ${USER_COLUMNS}, password_hash AS passwordHash
         FROM users
        WHERE email = ? COLLATE NOCASE`,
    )
    .get(normalizedEmail) as LoginUserRow | undefined;

  if (row === undefined) {
    // Equalise work with the wrong-password path before failing.
    verifyPasswordSync(password, DUMMY_PASSWORD_HASH);
    throw new InvalidCredentialsError();
  }

  if (!verifyPasswordSync(password, String(row.passwordHash))) {
    throw new InvalidCredentialsError();
  }

  if (String(row.status) !== 'active') {
    throw new AccountDisabledError();
  }

  const userId = Number(row.id);

  return withTransaction(db, () => {
    db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(
      now.toISOString(),
      userId,
    );
    const session = createSession(db, {
      userId,
      ttlSeconds,
      ipAddress,
      userAgent,
      now: clock,
    });
    return { session, user: mapUserRow(row) };
  });
}

/**
 * Validates a raw session token and returns the session plus its account.
 *
 * Typed failures (all `SessionError` subclasses with an HTTP `status`):
 *  - absent token                          -> `SessionMissingError` (401)
 *  - text that cannot be a token           -> `SessionTokenFormatError` (401)
 *  - no matching row                       -> `SessionNotFoundError` (401)
 *  - row was revoked (logout/reset)        -> `SessionRevokedError` (401)
 *  - now >= expires_at                     -> `SessionExpiredError` (401)
 *  - account no longer active              -> `AccountDisabledError` (403)
 *
 * Revocation is checked before expiry so a logged-out session always reports
 * `SESSION_REVOKED`, even long after it would have expired. Validation never
 * extends or mutates the session; call `rotateSession` for that.
 */
export function validateSession(
  db: DatabaseSync,
  rawSessionToken: unknown,
  options: SessionValidationOptions = {},
): AuthenticatedSession {
  assertDatabase(db);
  assertOptionsObject(options, 'options');

  if (
    rawSessionToken === undefined ||
    rawSessionToken === null ||
    rawSessionToken === ''
  ) {
    throw new SessionMissingError();
  }
  assertSessionToken(rawSessionToken);

  const now = resolveNow(options.now);
  ensureSessionSchema(db);

  const row = db
    .prepare(
      `SELECT ${SESSION_LOOKUP_COLUMNS}
         FROM ${SESSIONS_TABLE} s
         JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`,
    )
    .get(hashSessionToken(rawSessionToken)) as SessionLookupRow | undefined;

  if (row === undefined) {
    throw new SessionNotFoundError();
  }

  const revokedAt = nullableText(row.sessionRevokedAt);
  if (revokedAt !== null) {
    throw new SessionRevokedError(revokedAt);
  }

  const expiresAt = String(row.sessionExpiresAt);
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs) || now.getTime() >= expiresAtMs) {
    throw new SessionExpiredError(expiresAt);
  }

  if (String(row.status) !== 'active') {
    throw new AccountDisabledError();
  }

  const user = mapUserRow({
    id: row.userId,
    email: row.email,
    displayName: row.displayName,
    role: row.role,
    status: row.status,
    preferredLanguage: row.preferredLanguage,
  });

  return { session: mapSessionInfo(row), user };
}

/**
 * Rotates a valid session: issues a fresh token, extends expiry and replaces
 * the stored digest in one `UPDATE`.
 *
 * The old token stops validating immediately (it resolves to no row and fails
 * with `SessionNotFoundError`); the new token maps to the same session id and
 * original `createdAt`. A revoked, expired or unknown token is rejected with
 * the same typed errors as `validateSession` and leaves the row untouched.
 */
export function rotateSession(
  db: DatabaseSync,
  rawSessionToken: unknown,
  options: RotateSessionOptions = {},
): RotatedSession {
  assertDatabase(db);
  assertOptionsObject(options, 'options');
  const ttlSeconds = resolveTtlSeconds(options.ttlSeconds, DEFAULT_SESSION_TTL_SECONDS);
  const ipAddress = optionalText(options.ipAddress, 'ipAddress', MAX_IP_ADDRESS_LENGTH);
  const userAgent = optionalText(options.userAgent, 'userAgent', MAX_USER_AGENT_LENGTH);
  const now = resolveNow(options.now);
  const clock = () => now;

  ensureSessionSchema(db);

  return withTransaction(db, () => {
    const current = validateSession(db, rawSessionToken, { now: clock });

    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

    const result = db
      .prepare(
        `UPDATE ${SESSIONS_TABLE}
            SET token_hash = ?,
                expires_at = ?,
                ip_address = COALESCE(?, ip_address),
                user_agent = COALESCE(?, user_agent)
          WHERE id = ? AND revoked_at IS NULL`,
      )
      .run(tokenHash, expiresAt, ipAddress, userAgent, current.session.id);

    if (Number(result.changes) !== 1) {
      // Only reachable if the row was revoked between validation and update.
      throw new SessionRevokedError(now.toISOString());
    }

    return {
      session: {
        id: current.session.id,
        userId: current.session.userId,
        createdAt: current.session.createdAt,
        expiresAt,
      },
      token,
    };
  });
}

/**
 * Invalidates the session behind `rawSessionToken`.
 *
 * Idempotent and non-enumerating: unknown, malformed or already-revoked
 * tokens return `{ revoked: false, ... }` instead of throwing, so logout can
 * be called safely from any route handler. Returns `revoked: true` only when
 * this call stamped `revoked_at`. Afterwards `validateSession` on the same
 * token throws `SessionRevokedError`.
 */
export function logout(
  db: DatabaseSync,
  rawSessionToken: unknown,
  options: LogoutOptions = {},
): LogoutResult {
  assertDatabase(db);
  assertOptionsObject(options, 'options');
  const now = resolveNow(options.now);
  ensureSessionSchema(db);

  if (!isSessionToken(rawSessionToken)) {
    return { revoked: false, sessionId: null, revokedAt: null };
  }

  const row = db
    .prepare(`SELECT id, revoked_at AS revokedAt FROM ${SESSIONS_TABLE} WHERE token_hash = ?`)
    .get(hashSessionToken(rawSessionToken)) as SessionStateRow | undefined;

  if (row === undefined) {
    return { revoked: false, sessionId: null, revokedAt: null };
  }

  const sessionId = Number(row.id);
  const existingRevokedAt = nullableText(row.revokedAt);
  if (existingRevokedAt !== null) {
    return { revoked: false, sessionId, revokedAt: existingRevokedAt };
  }

  const revokedAt = now.toISOString();
  const result = db
    .prepare(
      `UPDATE ${SESSIONS_TABLE}
          SET revoked_at = ?
        WHERE id = ? AND revoked_at IS NULL`,
    )
    .run(revokedAt, sessionId);

  if (Number(result.changes) !== 1) {
    return { revoked: false, sessionId, revokedAt: null };
  }

  return { revoked: true, sessionId, revokedAt };
}

/**
 * Revokes every not-yet-revoked session belonging to `userId` (used for "log
 * out everywhere", account suspension and password reset). Returns how many
 * rows changed. Sessions of other accounts are untouched.
 */
export function logoutAllForUser(
  db: DatabaseSync,
  userId: number,
  options: LogoutOptions = {},
): LogoutAllResult {
  assertDatabase(db);
  assertUserId(userId);
  assertOptionsObject(options, 'options');
  const now = resolveNow(options.now);
  ensureSessionSchema(db);

  const revokedAt = now.toISOString();
  const result = db
    .prepare(
      `UPDATE ${SESSIONS_TABLE}
          SET revoked_at = ?
        WHERE user_id = ? AND revoked_at IS NULL`,
    )
    .run(revokedAt, userId);

  return { revokedCount: Number(result.changes), revokedAt };
}

/* -------------------------------------------------------------------------- */
/* Cookie plumbing                                                            */
/* -------------------------------------------------------------------------- */

export type SessionCookieSameSite = 'Lax' | 'Strict' | 'None';

export interface CookieAttributes {
  /** Lifetime in seconds. `0` expires the cookie immediately. */
  readonly maxAgeSeconds?: number;
  readonly path?: string;
  readonly domain?: string;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly sameSite?: SessionCookieSameSite;
  /** Instant used to compute the `Expires` attribute. Defaults to now. */
  readonly now?: () => Date;
}

export interface ClearSessionCookieOptions {
  readonly path?: string;
  readonly domain?: string;
  readonly secure?: boolean;
  readonly sameSite?: SessionCookieSameSite;
}

const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_VALUE_PATTERN = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/;
const COOKIE_PATH_PATTERN = /^\/[\x21-\x3a\x3c-\x7e]*$/;
const COOKIE_DOMAIN_PATTERN = /^[A-Za-z0-9.-]+$/;
const SAME_SITE_VALUES: readonly SessionCookieSameSite[] = Object.freeze([
  'Lax',
  'Strict',
  'None',
]);

function assertCookieName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !COOKIE_NAME_PATTERN.test(name)) {
    throw new RangeError('Cookie name is not a valid token.');
  }
}

function assertCookieValue(value: unknown): asserts value is string {
  if (typeof value !== 'string') {
    throw new TypeError('Cookie value must be a string.');
  }
  if (value.length > 4096) {
    throw new RangeError('Cookie value must not exceed 4096 characters.');
  }
  if (!COOKIE_VALUE_PATTERN.test(value)) {
    throw new RangeError('Cookie value contains characters that are not allowed.');
  }
}

function resolveCookieAttributes(options: CookieAttributes, defaultMaxAgeSeconds: number) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Cookie options must be an object.');
  }

  const maxAgeSeconds =
    options.maxAgeSeconds === undefined ? defaultMaxAgeSeconds : options.maxAgeSeconds;
  if (
    typeof maxAgeSeconds !== 'number' ||
    !Number.isInteger(maxAgeSeconds) ||
    maxAgeSeconds < 0 ||
    maxAgeSeconds > MAX_COOKIE_MAX_AGE_SECONDS
  ) {
    throw new RangeError(
      `maxAgeSeconds must be an integer between 0 and ${MAX_COOKIE_MAX_AGE_SECONDS}.`,
    );
  }

  const path = options.path === undefined ? SESSION_COOKIE_PATH : options.path;
  if (
    typeof path !== 'string' ||
    path.length > MAX_COOKIE_ATTRIBUTE_LENGTH ||
    !COOKIE_PATH_PATTERN.test(path)
  ) {
    throw new RangeError('Cookie path must start with "/" and contain no separators.');
  }

  let domain: string | undefined;
  if (options.domain !== undefined) {
    if (
      typeof options.domain !== 'string' ||
      options.domain.length > MAX_COOKIE_ATTRIBUTE_LENGTH ||
      !COOKIE_DOMAIN_PATTERN.test(options.domain)
    ) {
      throw new RangeError('Cookie domain is malformed.');
    }
    domain = options.domain;
  }

  const sameSite = options.sameSite === undefined ? SESSION_COOKIE_SAME_SITE : options.sameSite;
  if (!SAME_SITE_VALUES.includes(sameSite)) {
    throw new RangeError(`sameSite must be one of: ${SAME_SITE_VALUES.join(', ')}.`);
  }

  const secure = options.secure === undefined ? true : options.secure;
  if (typeof secure !== 'boolean') {
    throw new TypeError('secure must be a boolean.');
  }
  const httpOnly = options.httpOnly === undefined ? true : options.httpOnly;
  if (typeof httpOnly !== 'boolean') {
    throw new TypeError('httpOnly must be a boolean.');
  }

  const now = resolveNow(options.now);
  const expires = new Date(now.getTime() + maxAgeSeconds * 1000);

  return { maxAgeSeconds, path, domain, sameSite, secure, httpOnly, expires };
}

/**
 * Serializes one `Set-Cookie` header value. The value must consist of HTTP
 * cookie-octet characters, which every token this module issues does; names,
 * paths and domains are validated so header injection is impossible.
 */
export function serializeCookie(
  name: string,
  value: string,
  attributes: CookieAttributes = {},
): string {
  assertCookieName(name);
  assertCookieValue(value);
  const resolved = resolveCookieAttributes(attributes, 0);

  const parts = [`${name}=${value}`, `Max-Age=${resolved.maxAgeSeconds}`];
  parts.push(`Path=${resolved.path}`);
  if (resolved.domain !== undefined) parts.push(`Domain=${resolved.domain}`);
  parts.push(`Expires=${resolved.expires.toUTCString()}`);
  if (resolved.httpOnly) parts.push('HttpOnly');
  parts.push(`SameSite=${resolved.sameSite}`);
  if (resolved.secure) parts.push('Secure');
  return parts.join('; ');
}

/**
 * Builds the `Set-Cookie` header value that installs a freshly issued session
 * token. Defaults: 30-day Max-Age, `Path=/`, `HttpOnly`, `SameSite=Lax`,
 * `Secure`. The token must have the canonical shape, so an arbitrary string
 * can never be reflected into a response header.
 */
export function buildSessionCookie(
  token: unknown,
  options: CookieAttributes = {},
): string {
  assertSessionToken(token);
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Cookie options must be an object.');
  }
  const maxAgeSeconds =
    options.maxAgeSeconds === undefined
      ? DEFAULT_SESSION_TTL_SECONDS
      : options.maxAgeSeconds;
  if (typeof maxAgeSeconds !== 'number' || !Number.isInteger(maxAgeSeconds) || maxAgeSeconds <= 0) {
    // Clearing a cookie is the job of buildClearSessionCookie.
    throw new RangeError('maxAgeSeconds for a session cookie must be a positive integer.');
  }
  return serializeCookie(SESSION_COOKIE_NAME, token, {
    ...options,
    maxAgeSeconds,
  });
}

/**
 * Builds the `Set-Cookie` header value that removes the session cookie:
 * empty value, `Max-Age=0` and an `Expires` in the past, with the same
 * Path/Domain/Secure/SameSite attributes used when the cookie was set.
 */
export function buildClearSessionCookie(
  options: ClearSessionCookieOptions = {},
): string {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Cookie options must be an object.');
  }
  return serializeCookie(SESSION_COOKIE_NAME, '', {
    path: options.path,
    domain: options.domain,
    secure: options.secure,
    sameSite: options.sameSite,
    maxAgeSeconds: 0,
    httpOnly: true,
    now: () => new Date(0),
  });
}

/* -------------------------------------------------------------------------- */
/* Cookie and request extraction                                              */
/* -------------------------------------------------------------------------- */

/**
 * Extracts the raw session token from a `Cookie` request header.
 *
 * Returns null when the header is absent, the cookie is absent or empty, or
 * an invalid percent-escape cannot be decoded. Other cookies and whitespace
 * are handled per RFC 6265 parsing conventions.
 */
export function readSessionCookie(cookieHeader: unknown): string | null {
  if (typeof cookieHeader !== 'string' || cookieHeader.trim().length === 0) {
    return null;
  }

  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    const rawValue = part.slice(separator + 1).trim();
    if (rawValue.length === 0) return null;
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Extracts the raw session token from a framework request-like object.
 * Supports a WHATWG `Headers` instance (Next.js `Request`), a plain header
 * record (`{ cookie: '...' }`), or a `Map`. Returns null when unavailable.
 */
export function readSessionTokenFromRequest(request: unknown): string | null {
  if (request === null || typeof request !== 'object') return null;
  const headers = (request as { headers?: unknown }).headers;
  if (headers === null || headers === undefined) return null;

  let cookieHeader: unknown;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    try {
      cookieHeader = (headers as { get(name: string): unknown }).get('cookie');
    } catch {
      return null;
    }
  } else if (headers instanceof Map) {
    cookieHeader = headers.get('cookie') ?? headers.get('Cookie');
  } else if (typeof headers === 'object') {
    const record = headers as Record<string, unknown>;
    cookieHeader = record.cookie ?? record.Cookie;
  } else {
    return null;
  }

  return readSessionCookie(cookieHeader);
}

/**
 * Validates the session token found in a `Cookie` header. Throws
 * `SessionMissingError` when the cookie is absent, otherwise the typed errors
 * of `validateSession`.
 */
export function validateSessionFromCookieHeader(
  db: DatabaseSync,
  cookieHeader: unknown,
  options: SessionValidationOptions = {},
): AuthenticatedSession {
  const token = readSessionCookie(cookieHeader);
  if (token === null) throw new SessionMissingError();
  return validateSession(db, token, options);
}

/** Like `validateSessionFromCookieHeader`, but returns null on any failure. */
export function getSessionFromCookieHeader(
  db: DatabaseSync,
  cookieHeader: unknown,
  options: SessionValidationOptions = {},
): AuthenticatedSession | null {
  const token = readSessionCookie(cookieHeader);
  if (token === null) return null;
  try {
    return validateSession(db, token, options);
  } catch (error) {
    if (isSessionError(error)) return null;
    throw error;
  }
}

/**
 * Validates the session token carried by a request-like object. Route
 * handlers and pages use this so both surfaces resolve identity identically.
 */
export function validateSessionFromRequest(
  db: DatabaseSync,
  request: unknown,
  options: SessionValidationOptions = {},
): AuthenticatedSession {
  const token = readSessionTokenFromRequest(request);
  if (token === null) throw new SessionMissingError();
  return validateSession(db, token, options);
}

/** Like `validateSessionFromRequest`, but returns null on any failure. */
export function getSessionFromRequest(
  db: DatabaseSync,
  request: unknown,
  options: SessionValidationOptions = {},
): AuthenticatedSession | null {
  const token = readSessionTokenFromRequest(request);
  if (token === null) return null;
  try {
    return validateSession(db, token, options);
  } catch (error) {
    if (isSessionError(error)) return null;
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Role guards                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Every role that may enter the admin/CMS console. `support` and
 * `creator_manager` are read-only, `translator`, `moderator` and `editor`
 * hold scoped write permissions, and `content_admin`/`super_admin` hold all;
 * see `../admin/permissions.ts` for the authoritative matrix. `user` and
 * `creator` are never administrators.
 */
export const ADMIN_CONSOLE_ROLES: readonly AdminRole[] = Object.freeze([
  'support',
  'translator',
  'moderator',
  'editor',
  'content_admin',
  'creator_manager',
  'super_admin',
]);

/**
 * Minimal actor shape accepted by the guards. A `SessionUser` from
 * `validateSession` satisfies it; so does an actor loaded from another
 * trusted source. `status`, when present, must be `active`.
 */
export interface ActorLike {
  readonly id: number;
  readonly role: AdminRole | string;
  readonly status?: string;
}

/** True when `value` looks like an authenticated actor with an id and role. */
export function isActorLike(value: unknown): value is ActorLike {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as { id?: unknown; role?: unknown; status?: unknown };
  return (
    typeof candidate.id === 'number' &&
    Number.isSafeInteger(candidate.id) &&
    candidate.id > 0 &&
    typeof candidate.role === 'string' &&
    candidate.role.length > 0 &&
    (candidate.status === undefined || typeof candidate.status === 'string')
  );
}

function requireActiveActor(actor: unknown): ActorLike {
  if (!isActorLike(actor)) {
    throw new UnauthenticatedError();
  }
  if (actor.status !== undefined && actor.status !== 'active') {
    throw new ForbiddenError('This action requires an active account.');
  }
  return actor;
}

/**
 * Requires any authenticated, active actor. Throws `UnauthenticatedError`
 * (401) for missing/malformed identities and `ForbiddenError` (403) for an
 * account that is not active. Returns the actor for chaining.
 */
export function requireUser<T extends ActorLike>(actor: T): T {
  requireActiveActor(actor);
  return actor;
}

/**
 * Requires the actor to hold one of `roles`. Membership is exact string
 * comparison: a forged or unknown role is never implicitly allowed, and an
 * empty role list always denies.
 */
export function requireRole<T extends ActorLike>(
  actor: T,
  roles: AdminRole | readonly AdminRole[],
): T {
  requireActiveActor(actor);
  const allowed: readonly string[] = typeof roles === 'string' ? [roles] : roles;
  if (allowed.length === 0) {
    throw new ForbiddenError('This action is restricted.');
  }
  if (!allowed.includes(actor.role)) {
    throw new ForbiddenError(
      `Role "${actor.role}" is not allowed to perform this action.`,
    );
  }
  return actor;
}

/** Requires the actor to be able to enter the admin/CMS console. */
export function requireAdmin<T extends ActorLike>(actor: T): T {
  return requireRole(actor, ADMIN_CONSOLE_ROLES);
}

/**
 * Requires the actor's role to grant `permission`, according to the single
 * admin permission matrix. Delegates to the same pure check the admin
 * repositories use, so route guards and repository writes always agree.
 */
export function requirePermission<T extends ActorLike>(
  actor: T,
  permission: AdminPermission,
): T {
  requireActiveActor(actor);
  if (!hasAdminPermission(actor.role, permission)) {
    throw new ForbiddenError(
      `Role "${actor.role}" is not allowed to perform ${String(permission)}.`,
    );
  }
  return actor;
}

/** Non-throwing counterpart of `requirePermission`. */
export function hasPermission(actor: unknown, permission: unknown): boolean {
  if (!isActorLike(actor)) return false;
  if (actor.status !== undefined && actor.status !== 'active') return false;
  if (!isAdminPermission(permission)) return false;
  return hasAdminPermission(actor.role, permission);
}

/* -------------------------------------------------------------------------- */
/* Ownership guards                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Shape of a user-owned resource. Repositories expose the owner as `userId`
 * (or, for legacy rows, `ownerId`). `isPublic`/`is_public`/`visibility` mark
 * resources that may additionally be readable by non-owners when a caller
 * opts in with `{ allowPublic: true }`.
 */
export interface OwnedResource {
  readonly userId?: unknown;
  readonly ownerId?: unknown;
  readonly isPublic?: unknown;
  readonly is_public?: unknown;
  readonly visibility?: unknown;
}

export interface OwnershipOptions {
  /** Allow non-owner access to resources explicitly marked public/shared. */
  readonly allowPublic?: boolean;
}

function normalizeIdentity(value: unknown): number | string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) && asNumber > 0 ? asNumber : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > 200) return null;
    if (/^[0-9]+$/.test(trimmed)) {
      const asNumber = Number(trimmed);
      return Number.isSafeInteger(asNumber) && asNumber > 0 ? asNumber : null;
    }
    return trimmed;
  }
  return null;
}

/**
 * True when two owner identifiers refer to the same account. Numeric ids and
 * their decimal string spelling (`7` and `"7"`) are equivalent because SQLite
 * may surface ids as either; everything else compares exactly.
 */
export function sameUserIdentity(left: unknown, right: unknown): boolean {
  const a = normalizeIdentity(left);
  const b = normalizeIdentity(right);
  if (a === null || b === null) return false;
  return a === b;
}

function ownerOfResource(resource: OwnedResource): unknown {
  if (resource.userId !== undefined && resource.userId !== null) return resource.userId;
  if (resource.ownerId !== undefined && resource.ownerId !== null) return resource.ownerId;
  return null;
}

function isPubliclyVisible(resource: OwnedResource): boolean {
  return (
    resource.isPublic === true ||
    resource.isPublic === 1 ||
    resource.is_public === true ||
    resource.is_public === 1 ||
    resource.visibility === 'public' ||
    resource.visibility === 'shared'
  );
}

function assertOwnershipOptions(options: unknown): asserts options is OwnershipOptions {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('ownership options must be an object.');
  }
  const allowPublic = (options as { allowPublic?: unknown }).allowPublic;
  if (allowPublic !== undefined && typeof allowPublic !== 'boolean') {
    throw new TypeError('allowPublic must be a boolean.');
  }
}

/**
 * Requires `actor` to own the resource whose owner id is `ownerId` (for
 * route handlers that hold only a foreign key).
 *
 * Fails closed: unauthenticated callers get `UnauthenticatedError` (401); a
 * missing/unknown owner is denied; a different account's resource is denied
 * with `OwnershipError` (code `OWNERSHIP_DENIED`, 403). Only an explicit
 * owner match succeeds; there is no implicit admin override.
 */
export function requireOwnershipOf<T extends ActorLike>(
  actor: T,
  ownerId: unknown,
): T {
  const active = requireActiveActor(actor);

  const owner = normalizeIdentity(ownerId);
  if (owner === null) {
    throw new OwnershipError();
  }
  if (sameUserIdentity(active.id, owner)) {
    return actor;
  }
  throw new OwnershipError();
}

/**
 * Requires `actor` to own `resource` (see `requireOwnershipOf`). The optional
 * public/shared bypass only applies when `{ allowPublic: true }` is passed;
 * private resources are never accessible to another user.
 */
export function requireOwnership<T extends OwnedResource>(
  actor: unknown,
  resource: T,
  options: OwnershipOptions = {},
): T {
  const active = requireActiveActor(actor);
  assertOwnershipOptions(options);
  if (resource === null || typeof resource !== 'object' || Array.isArray(resource)) {
    throw new OwnershipError();
  }

  const owner = ownerOfResource(resource);
  if (sameUserIdentity(active.id, owner)) {
    return resource;
  }
  if (options.allowPublic === true && isPubliclyVisible(resource)) {
    return resource;
  }
  throw new OwnershipError();
}

/** Non-throwing counterpart of `requireOwnership`. */
export function canAccessOwnedResource(
  actor: unknown,
  resource: unknown,
  options: OwnershipOptions = {},
): boolean {
  try {
    requireOwnership(actor, resource as OwnedResource, options);
    return true;
  } catch (error) {
    if (isAuthorizationError(error)) return false;
    throw error;
  }
}
