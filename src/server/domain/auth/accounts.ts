/**
 * Account lifecycle services: registration, login, logout and password
 * recovery (PRD sections 11, 12, 13, 26 and 28).
 *
 * This module is framework-agnostic: it takes an open `node:sqlite` handle and
 * plain input objects, and delegates credential checks, password hashing,
 * session issuance and recovery-token delivery to the existing auth domain
 * modules (`passwords.ts`, `session.ts`, `tokens.ts`). It never touches HTTP,
 * cookies-as-headers, or the network.
 *
 * Guarantees:
 *  - Every failure is a typed `AuthError` carrying a machine-readable `code`,
 *    an HTTP `status`, a dictionary `messageKey` (see `strings.ts`) and the
 *    offending `field` when one applies. No error message ever contains a
 *    password, a password hash or a raw session/recovery token.
 *  - Registration normalizes the e-mail address (trim + lower-case), rejects
 *    duplicates with the specific `EMAIL_TAKEN` code and writes the account,
 *    its default preferences row and the first session atomically.
 *  - Login returns the same generic `INVALID_CREDENTIALS` error for an unknown
 *    address and a wrong password, so account existence is never disclosed.
 *  - Recovery always reports the same accepted result. A recovery token and
 *    its local outbox record are created only when a matching active account
 *    exists; an unknown address writes nothing.
 */
import type { DatabaseSync } from 'node:sqlite';

import { hashPasswordSync, type ScryptParams } from './passwords.ts';
import {
  AccountDisabledError,
  InvalidCredentialsError,
  buildClearSessionCookie,
  createSession,
  login as loginSession,
  logout as logoutSession,
  type CreatedSession,
  type SessionUser,
} from './session.ts';
import {
  issuePasswordRecoveryToken,
} from './tokens.ts';
import {
  getAuthStrings,
  type AuthErrorCode,
  type AuthMessageKey,
} from './strings.ts';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

export const EMAIL_MAX_LENGTH = 320;
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_BYTES = 1024;
export const DISPLAY_NAME_MAX_LENGTH = 100;
export const SUPPORTED_PROFILE_LANGUAGES = ['en', 'fa'] as const;

export type ProfileLanguage = (typeof SUPPORTED_PROFILE_LANGUAGES)[number];

const EMAIL_PATTERN = /^[^\s@\r\n]+@[^\s@\r\n]+\.[^\s@\r\n]+$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

/** HTTP status associated with each auth error code. */
export const AUTH_ERROR_STATUS: Readonly<Record<AuthErrorCode, number>> = Object.freeze({
  VALIDATION_ERROR: 400,
  EMAIL_TAKEN: 409,
  INVALID_CREDENTIALS: 401,
  ACCOUNT_DISABLED: 403,
  RATE_LIMITED: 429,
  METHOD_NOT_ALLOWED: 405,
  NOT_FOUND: 404,
  INTERNAL_ERROR: 500,
});

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export interface AuthErrorOptions {
  readonly field?: string | null;
  readonly cause?: unknown;
}

/**
 * Typed failure raised by every account service. `message` is the English
 * dictionary string for `messageKey`; route handlers localize using the
 * request locale and the same key.
 */
export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly status: number;
  readonly messageKey: AuthMessageKey;
  readonly field: string | null;

  constructor(code: AuthErrorCode, messageKey: AuthMessageKey, options: AuthErrorOptions = {}) {
    super(getAuthStrings('en')[messageKey], options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AuthError';
    this.code = code;
    this.status = AUTH_ERROR_STATUS[code];
    this.messageKey = messageKey;
    this.field = options.field ?? null;
  }
}

export function isAuthError(value: unknown): value is AuthError {
  return value instanceof AuthError;
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

export interface AuthFieldError {
  readonly field: string;
  readonly messageKey: AuthMessageKey;
}

export interface RegistrationInput {
  readonly email?: unknown;
  readonly password?: unknown;
  readonly displayName?: unknown;
  readonly preferredLanguage?: unknown;
}

export interface LoginInput {
  readonly email?: unknown;
  readonly password?: unknown;
}

export interface RecoveryInput {
  readonly email?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateEmailValue(value: unknown, errors: AuthFieldError[]): string | null {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    errors.push({ field: 'email', messageKey: 'auth.validation.emailRequired' });
    return null;
  }
  if (typeof value !== 'string') {
    errors.push({ field: 'email', messageKey: 'auth.validation.emailInvalid' });
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized.length > EMAIL_MAX_LENGTH) {
    errors.push({ field: 'email', messageKey: 'auth.validation.emailTooLong' });
    return null;
  }
  if (CONTROL_CHARACTER_PATTERN.test(normalized) || !EMAIL_PATTERN.test(normalized)) {
    errors.push({ field: 'email', messageKey: 'auth.validation.emailInvalid' });
    return null;
  }
  return normalized;
}

function validatePasswordValue(
  value: unknown,
  errors: AuthFieldError[],
  options: { readonly enforceStrength: boolean },
): void {
  if (value === undefined || value === null || value === '') {
    errors.push({ field: 'password', messageKey: 'auth.validation.passwordRequired' });
    return;
  }
  if (typeof value !== 'string') {
    errors.push({ field: 'password', messageKey: 'auth.validation.passwordRequired' });
    return;
  }
  if (Buffer.byteLength(value, 'utf8') > PASSWORD_MAX_BYTES) {
    errors.push({ field: 'password', messageKey: 'auth.validation.passwordTooLong' });
    return;
  }
  if (options.enforceStrength && value.length < PASSWORD_MIN_LENGTH) {
    errors.push({ field: 'password', messageKey: 'auth.validation.passwordTooShort' });
  }
}

function isProfileLanguage(value: unknown): value is ProfileLanguage {
  return value === 'en' || value === 'fa';
}

/**
 * Validates a registration payload and returns every field error with a
 * dictionary key. An empty array means the payload is well-formed.
 */
export function validateRegistrationInput(input: unknown): AuthFieldError[] {
  const errors: AuthFieldError[] = [];
  if (!isPlainObject(input)) {
    return [{ field: 'body', messageKey: 'auth.validation.bodyInvalid' }];
  }

  validateEmailValue(input.email, errors);
  validatePasswordValue(input.password, errors, { enforceStrength: true });

  if (
    input.displayName === undefined ||
    input.displayName === null ||
    (typeof input.displayName === 'string' && input.displayName.trim() === '')
  ) {
    errors.push({ field: 'displayName', messageKey: 'auth.validation.displayNameRequired' });
  } else if (typeof input.displayName !== 'string') {
    errors.push({ field: 'displayName', messageKey: 'auth.validation.displayNameRequired' });
  } else if (input.displayName.trim().length > DISPLAY_NAME_MAX_LENGTH) {
    errors.push({ field: 'displayName', messageKey: 'auth.validation.displayNameTooLong' });
  } else if (CONTROL_CHARACTER_PATTERN.test(input.displayName)) {
    errors.push({ field: 'displayName', messageKey: 'auth.validation.displayNameRequired' });
  }

  if (input.preferredLanguage !== undefined) {
    if (!isProfileLanguage(input.preferredLanguage)) {
      errors.push({ field: 'preferredLanguage', messageKey: 'auth.validation.languageInvalid' });
    }
  }

  return errors;
}

/** Validates a login payload. Format errors are 400; wrong credentials 401. */
export function validateLoginInput(input: unknown): AuthFieldError[] {
  const errors: AuthFieldError[] = [];
  if (!isPlainObject(input)) {
    return [{ field: 'body', messageKey: 'auth.validation.bodyInvalid' }];
  }
  validateEmailValue(input.email, errors);
  validatePasswordValue(input.password, errors, { enforceStrength: false });
  return errors;
}

/** Validates a password-recovery request payload. */
export function validateRecoveryInput(input: unknown): AuthFieldError[] {
  const errors: AuthFieldError[] = [];
  if (!isPlainObject(input)) {
    return [{ field: 'body', messageKey: 'auth.validation.bodyInvalid' }];
  }
  validateEmailValue(input.email, errors);
  return errors;
}

function firstValidationError(errors: readonly AuthFieldError[]): AuthError {
  const first = errors[0] ?? { field: 'body', messageKey: 'auth.validation.bodyInvalid' };
  return new AuthError('VALIDATION_ERROR', first.messageKey, { field: first.field });
}

/* -------------------------------------------------------------------------- */
/* Registration                                                               */
/* -------------------------------------------------------------------------- */

export interface RegisterInput extends RegistrationInput {
  readonly preferredLanguage?: ProfileLanguage;
  readonly now?: () => Date;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  /** Override scrypt work factor (tests use a fast cost). */
  readonly hashParams?: Partial<ScryptParams>;
}

export interface RegisterResult {
  readonly user: SessionUser;
  readonly session: CreatedSession;
  /** Raw session token, returned once for the `Set-Cookie` header. */
  readonly token: string;
}

function nowIso(now?: () => Date): Date {
  if (now === undefined) return new Date();
  const value = now();
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new TypeError('now must return a valid Date.');
  }
  return new Date(value.getTime());
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.toLowerCase().includes('unique constraint');
}

function optionalText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return trimmed.slice(0, maxLength);
}

/**
 * Creates an account, its default preferences row and its first session.
 *
 * @throws {AuthError} `VALIDATION_ERROR` (400) for malformed input and
 *   `EMAIL_TAKEN` (409) when the normalized address already exists.
 */
export function registerAccount(db: DatabaseSync, input: unknown): RegisterResult {
  assertDatabase(db);
  const errors = validateRegistrationInput(input);
  if (errors.length > 0) throw firstValidationError(errors);

  const payload = input as Required<Pick<RegistrationInput, 'email' | 'password' | 'displayName'>> &
    RegistrationInput;
  const email = validateEmailValue(payload.email, []) as string;
  const password = payload.password as string;
  const displayName = (payload.displayName as string).trim();
  const preferredLanguage: ProfileLanguage = isProfileLanguage(payload.preferredLanguage)
    ? payload.preferredLanguage
    : 'en';
  const options = payload as RegisterInput;
  const now = nowIso(options.now);
  const createdAt = now.toISOString();

  if (emailExists(db, email)) {
    throw new AuthError('EMAIL_TAKEN', 'auth.error.emailTaken', { field: 'email' });
  }

  const passwordHash = hashPasswordSync(password, options.hashParams ?? {});

  db.exec('BEGIN IMMEDIATE');
  try {
    // Re-check inside the write transaction so two concurrent requests cannot
    // both pass the pre-check and reach the UNIQUE constraint.
    if (emailExists(db, email)) {
      throw new AuthError('EMAIL_TAKEN', 'auth.error.emailTaken', { field: 'email' });
    }

    const result = db
      .prepare(
        `INSERT INTO users
           (email, password_hash, display_name, role, status, preferred_language,
            created_at, updated_at)
         VALUES (?, ?, ?, 'user', 'active', ?, ?, ?)`,
      )
      .run(email, passwordHash, displayName, preferredLanguage, createdAt, createdAt);

    const userId = Number(result.lastInsertRowid);

    db.prepare(
      `INSERT OR IGNORE INTO user_preferences
         (user_id, preferred_language, created_at, updated_at)
       VALUES (?, ?, ?, ?)`,
    ).run(userId, preferredLanguage, createdAt, createdAt);

    const session = createSession(db, {
      userId,
      now: () => now,
      ipAddress: optionalText(options.ipAddress, 64),
      userAgent: optionalText(options.userAgent, 512),
    });

    db.exec('COMMIT');

    const user: SessionUser = {
      id: userId,
      email,
      displayName,
      role: 'user',
      status: 'active',
      preferredLanguage,
    };

    return { user, session, token: session.token };
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // SQLite may already have rolled back; the original error is what matters.
    }
    if (error instanceof AuthError) throw error;
    if (isUniqueConstraintError(error)) {
      throw new AuthError('EMAIL_TAKEN', 'auth.error.emailTaken', { field: 'email', cause: error });
    }
    throw error;
  }
}

function emailExists(db: DatabaseSync, normalizedEmail: string): boolean {
  const row = db
    .prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE LIMIT 1')
    .get(normalizedEmail);
  return row !== undefined && row !== null;
}

/* -------------------------------------------------------------------------- */
/* Login and logout                                                           */
/* -------------------------------------------------------------------------- */

export interface LoginAccountInput extends LoginInput {
  readonly ttlSeconds?: number;
  readonly now?: () => Date;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
}

export interface LoginAccountResult {
  readonly user: SessionUser;
  readonly session: CreatedSession;
  readonly token: string;
}

/**
 * Authenticates an e-mail/password pair and opens a session.
 *
 * Unknown address and wrong password both surface as the single generic
 * `INVALID_CREDENTIALS` error; the domain's timing-equalised path is reused
 * from `session.login`.
 */
export function loginAccount(db: DatabaseSync, input: unknown): LoginAccountResult {
  assertDatabase(db);
  const errors = validateLoginInput(input);
  if (errors.length > 0) throw firstValidationError(errors);

  const payload = input as LoginInput & LoginAccountInput;
  const email = String(payload.email).trim().toLowerCase();
  const password = String(payload.password);

  try {
    const result = loginSession(db, {
      email,
      password,
      ...(payload.ttlSeconds === undefined ? {} : { ttlSeconds: payload.ttlSeconds }),
      ...(payload.now === undefined ? {} : { now: payload.now }),
      ...(payload.ipAddress === undefined ? {} : { ipAddress: payload.ipAddress }),
      ...(payload.userAgent === undefined ? {} : { userAgent: payload.userAgent }),
    });
    return { user: result.user, session: result.session, token: result.session.token };
  } catch (error) {
    if (error instanceof InvalidCredentialsError) {
      throw new AuthError('INVALID_CREDENTIALS', 'auth.error.invalidCredentials', {
        cause: error,
      });
    }
    if (error instanceof AccountDisabledError) {
      throw new AuthError('ACCOUNT_DISABLED', 'auth.error.accountDisabled', { cause: error });
    }
    throw error;
  }
}

export interface LogoutAccountResult {
  readonly revoked: boolean;
  /** `Set-Cookie` header value that expires the session cookie. */
  readonly cookie: string;
}

/**
 * Ends the session behind `rawSessionToken` (idempotent, non-enumerating) and
 * returns the cookie-clearing header. Unknown or malformed tokens succeed with
 * `revoked: false`; the clear cookie is always returned.
 */
export function logoutAccount(db: DatabaseSync, rawSessionToken: unknown): LogoutAccountResult {
  assertDatabase(db);
  const result = logoutSession(db, rawSessionToken);
  return { revoked: result.revoked, cookie: buildClearSessionCookie() };
}

/* -------------------------------------------------------------------------- */
/* Password recovery                                                          */
/* -------------------------------------------------------------------------- */

export interface RecoveryRequestResult {
  readonly accepted: true;
  readonly messageKey: 'auth.recovery.requested';
  /**
   * Internal marker for tests and logs: the outbox id when a recovery token
   * was issued, otherwise null. Route handlers must never serialize it.
   */
  readonly outboxId: string | null;
}

/**
 * Requests a password recovery code.
 *
 * For a known active account this issues a single-use recovery token through
 * `tokens.issuePasswordRecoveryToken`, which writes exactly one local outbox
 * record. For an unknown address, a disabled account or twice-submitted
 * address no token and no outbox row is written. The return value is
 * identical apart from the internal `outboxId` marker, so callers cannot
 * disclose account existence.
 */
export function requestPasswordRecovery(
  db: DatabaseSync,
  input: unknown,
  options: { readonly now?: () => Date } = {},
): RecoveryRequestResult {
  assertDatabase(db);
  const errors = validateRecoveryInput(input);
  if (errors.length > 0) throw firstValidationError(errors);

  const payload = input as RecoveryInput;
  const email = String(payload.email).trim().toLowerCase();

  const row = db
    .prepare('SELECT id, email, status FROM users WHERE email = ? COLLATE NOCASE LIMIT 1')
    .get(email) as { id: number; email: string; status: string } | undefined;

  if (row === undefined || String(row.status) !== 'active') {
    return { accepted: true, messageKey: 'auth.recovery.requested', outboxId: null };
  }

  const issued = issuePasswordRecoveryToken(db, {
    userId: String(row.id),
    recipient: String(row.email),
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  return {
    accepted: true,
    messageKey: 'auth.recovery.requested',
    outboxId: issued.outbox.id,
  };
}

/* -------------------------------------------------------------------------- */
/* Shared helpers                                                             */
/* -------------------------------------------------------------------------- */

function assertDatabase(db: unknown): asserts db is DatabaseSync {
  if (
    db === null ||
    typeof db !== 'object' ||
    typeof (db as { prepare?: unknown }).prepare !== 'function' ||
    typeof (db as { exec?: unknown }).exec !== 'function'
  ) {
    throw new TypeError('A database handle from node:sqlite is required.');
  }
}
