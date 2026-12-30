/**
 * Authorization guard for the personal cookbook surface.
 *
 * Every cookbook route and every export/print builder is scoped to exactly one
 * authenticated user. This module provides the single check that converts a
 * missing, empty or malformed identity into a typed authorization error
 * (`UNAUTHORIZED`, HTTP 401), so callers cannot accidentally fall through to
 * an anonymous or shared view.
 *
 * The session lookup is a thin wrapper over the existing token module's
 * `verifySession`; it accepts any raw session token, returns the owning user
 * id or null, and never throws for malformed tokens.
 */
import type { DatabaseSync } from 'node:sqlite';
import { verifySession } from '../auth/tokens.ts';

/** Name of the cookie carrying the raw session token. */
export const SESSION_COOKIE_NAME = 'cookella_session';

/** Error code returned for every unauthenticated cookbook access. */
export const UNAUTHORIZED_CODE = 'UNAUTHORIZED' as const;

/** Typed authorization failure raised by the cookbook surface. */
export class CookbookAuthError extends Error {
  readonly code: typeof UNAUTHORIZED_CODE = UNAUTHORIZED_CODE;
  readonly status = 401;

  constructor(message = 'Authentication is required to access the cookbook.') {
    super(message);
    this.name = 'CookbookAuthError';
  }
}

/** Type guard for authorization failures raised by this module. */
export function isCookbookAuthError(value: unknown): value is CookbookAuthError {
  return value instanceof CookbookAuthError;
}

/**
 * Returns the user id when the caller is authenticated; otherwise throws a
 * `CookbookAuthError`. Whitespace-only ids are treated as absent.
 */
export function requireCookbookUser(userId: unknown): string {
  if (typeof userId !== 'string' || userId.trim() === '') {
    throw new CookbookAuthError();
  }
  return userId;
}

/**
 * Resolves a raw session token to a user id using the active session record.
 * Returns null for unknown, revoked, expired or malformed tokens.
 */
export function resolveSessionUserId(
  db: DatabaseSync,
  rawSessionToken: unknown,
  options: { now?: () => Date } = {},
): string | null {
  if (typeof rawSessionToken !== 'string' || rawSessionToken.trim() === '') {
    return null;
  }
  try {
    const session = verifySession(db, rawSessionToken, options);
    return session === null ? null : String(session.userId);
  } catch {
    return null;
  }
}

/**
 * Extracts the session cookie value from a raw `Cookie` request header.
 * Returns null when the header or cookie is absent or malformed.
 */
export function readSessionCookie(cookieHeader: unknown): string | null {
  if (typeof cookieHeader !== 'string' || cookieHeader.trim() === '') return null;
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    const rawValue = part.slice(separator + 1).trim();
    if (rawValue === '') return null;
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return null;
}
