/**
 * Framework-agnostic HTTP handler for the account API (PRD sections 11-13, 26,
 * 28). The Next.js route file and the unit tests share this code path.
 *
 * Routes (optionally prefixed with `/en` or `/fa`, and with or without an
 * `/api` prefix):
 *
 *   POST /auth/register   { email, password, displayName?, preferredLanguage? }
 *   POST /auth/login      { email, password }
 *   POST /auth/logout     (session cookie)
 *   POST /auth/recovery   { email }
 *
 * Responses are plain `{ status, headers, body }` objects with a JSON body:
 *
 *   success: { ok: true, messageKey, message, ... }
 *   failure: { error: { code, messageKey, message, field?, details? } }
 *
 * Error codes: 400 VALIDATION_ERROR, 401 INVALID_CREDENTIALS, 403
 * ACCOUNT_DISABLED, 404 NOT_FOUND, 405 METHOD_NOT_ALLOWED, 409 EMAIL_TAKEN,
 * 429 RATE_LIMITED, 500 INTERNAL_ERROR. Every `message` is resolved from the
 * localized auth dictionary (`strings.ts`) using `messageKey`; no raw English
 * text is produced in the handler.
 */
import type { DatabaseSync } from 'node:sqlite';

import { resolveLocaleCode, type LocaleCode } from '../../i18n/locale.ts';
import {
  RateLimitError,
  RateLimiter,
  buildRateLimitHeaders,
} from '../security/rate-limit.ts';
import {
  AuthError,
  loginAccount,
  logoutAccount,
  registerAccount,
  requestPasswordRecovery,
  validateLoginInput,
  validateRecoveryInput,
  validateRegistrationInput,
  type AuthFieldError,
} from './accounts.ts';
import type { ScryptParams } from './passwords.ts';
import {
  buildSessionCookie,
  readSessionCookie,
  readSessionTokenFromRequest,
} from './session.ts';
import {
  AUTH_ERROR_MESSAGE_KEYS,
  getAuthStrings,
  type AuthErrorCode,
  type AuthMessageKey,
} from './strings.ts';

/* -------------------------------------------------------------------------- */
/* Request and response shapes                                                */
/* -------------------------------------------------------------------------- */

export interface AuthRequest {
  readonly method?: string;
  readonly path: string;
  /** Parsed JSON object, raw JSON/text string, or undefined. */
  readonly body?: unknown;
  readonly headers?: Record<string, string | undefined>;
  /** Raw `Cookie` header value when the transport has already extracted it. */
  readonly cookie?: string | null;
  /** Network identity used by the client rate-limit bucket. */
  readonly clientKey?: string | null;
  /** Stable account identifier (usually the e-mail address) for the account bucket. */
  readonly accountKey?: string | null;
  /** Explicit locale override (e.g. from a form field or query string). */
  readonly locale?: string | null;
}

export interface AuthResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export interface AuthRouteDeps {
  readonly db: DatabaseSync;
  /** Shared limiter; when omitted, rate-limit hooks are a no-op. */
  readonly limiter?: RateLimiter;
  readonly now?: () => Date;
  /** Override scrypt work factor (tests use a fast cost). */
  readonly hashParams?: Partial<ScryptParams>;
}

const JSON_TYPE = 'application/json; charset=utf-8';
const MAX_BODY_LENGTH = 16 * 1024;
const KNOWN_ROUTES = new Set(['register', 'login', 'logout', 'recovery']);

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function json(
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): AuthResponse {
  return {
    status,
    headers: {
      'content-type': JSON_TYPE,
      'cache-control': 'no-store',
      ...extraHeaders,
    },
    body: `${JSON.stringify(payload, null, 2)}\n`,
  };
}

function errorResponse(
  status: number,
  code: AuthErrorCode,
  messageKey: AuthMessageKey,
  locale: LocaleCode,
  details?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): AuthResponse {
  const strings = getAuthStrings(locale);
  const error: Record<string, unknown> = {
    code,
    messageKey,
    message: strings[messageKey],
  };
  if (details !== undefined) error.details = details;
  return json(status, { ok: false, error }, extraHeaders);
}

function headerValue(
  headers: AuthRequest['headers'] | undefined,
  name: string,
): string | undefined {
  if (headers === undefined || headers === null) return undefined;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) {
      const value = headers[key];
      return typeof value === 'string' ? value : undefined;
    }
  }
  return undefined;
}

interface ParsedBody {
  readonly value: unknown;
  readonly error: AuthFieldError | null;
}

function parseBody(raw: unknown): ParsedBody {
  if (raw === undefined || raw === null) {
    return { value: {}, error: null };
  }
  if (typeof raw === 'string') {
    if (raw.length > MAX_BODY_LENGTH) {
      return {
        value: null,
        error: { field: 'body', messageKey: 'auth.validation.bodyInvalid' },
      };
    }
    const trimmed = raw.trim();
    if (trimmed === '') return { value: {}, error: null };
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {
        value: null,
        error: { field: 'body', messageKey: 'auth.validation.bodyInvalid' },
      };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        value: null,
        error: { field: 'body', messageKey: 'auth.validation.bodyInvalid' },
      };
    }
    return { value: parsed, error: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      value: null,
      error: { field: 'body', messageKey: 'auth.validation.bodyInvalid' },
    };
  }
  return { value: raw, error: null };
}

interface SplitPath {
  readonly locale: LocaleCode | null;
  readonly route: string | null;
  readonly extra: readonly string[];
}

function splitPath(rawPath: unknown): SplitPath {
  if (typeof rawPath !== 'string') return { locale: null, route: null, extra: [] };
  let cleaned = rawPath.trim().replace(/[?#].*$/, '');
  const parts = cleaned.split('/').filter((part) => part !== '');
  let locale: LocaleCode | null = null;
  if (parts.length > 0 && (parts[0] === 'en' || parts[0] === 'fa')) {
    locale = parts[0];
    parts.shift();
  }
  if (parts[0] === 'api') parts.shift();
  if (parts[0] !== 'auth') return { locale, route: null, extra: [] };
  parts.shift();
  return { locale, route: parts[0] ?? null, extra: parts.slice(1) };
}

function resolveLocale(
  split: SplitPath,
  request: AuthRequest,
  body: unknown,
): LocaleCode {
  if (split.locale !== null) return split.locale;
  if (typeof request.locale === 'string' && request.locale.trim() !== '') {
    return resolveLocaleCode(request.locale);
  }
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const candidate = (body as Record<string, unknown>).locale;
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return resolveLocaleCode(candidate);
    }
  }
  const acceptLanguage = headerValue(request.headers, 'accept-language');
  if (typeof acceptLanguage === 'string' && acceptLanguage.trim() !== '') {
    const first = acceptLanguage.split(',')[0] ?? '';
    return resolveLocaleCode(first.trim());
  }
  return 'en';
}

function readCookieToken(request: AuthRequest): string | null {
  if (typeof request.cookie === 'string') {
    const value = readSessionCookie(request.cookie);
    if (value !== null) return value;
  }
  if (request.headers !== undefined) {
    const fromHeaders = readSessionTokenFromRequest({ headers: request.headers });
    if (fromHeaders !== null) return fromHeaders;
  }
  return null;
}

function rateLimitHeaders(response: AuthResponse, decision: ReturnType<RateLimiter['check']>): AuthResponse {
  const headers = new Headers(response.headers);
  for (const [name, value] of buildRateLimitHeaders(decision)) {
    headers.set(name, value);
  }
  const merged: Record<string, string> = {};
  headers.forEach((value, key) => {
    merged[key] = value;
  });
  return { status: response.status, headers: merged, body: response.body };
}

function rateLimitResponse(error: RateLimitError, locale: LocaleCode): AuthResponse {
  const strings = getAuthStrings(locale);
  const messageKey = AUTH_ERROR_MESSAGE_KEYS.RATE_LIMITED;
  return json(
    429,
    {
      ok: false,
      error: {
        code: 'RATE_LIMITED',
        messageKey,
        message: strings[messageKey],
        details: {
          retryAfterSeconds: error.retryAfterSeconds,
          endpoint: error.endpoint,
          scope: error.scope,
        },
      },
    },
    {
      'retry-after': String(error.retryAfterSeconds),
      'ratelimit-limit': String(error.limit),
      'ratelimit-remaining': '0',
      'ratelimit-reset': String(error.resetAfterSeconds),
    },
  );
}

function serializeUser(user: {
  id: number;
  email: string;
  displayName: string;
  role: string;
  status: string;
  preferredLanguage: string;
}): Record<string, unknown> {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    preferredLanguage: user.preferredLanguage,
  };
}

function serializeSession(session: {
  id: number;
  userId: number;
  createdAt: string;
  expiresAt: string;
}): Record<string, unknown> {
  return {
    id: session.id,
    userId: session.userId,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
  };
}

function validationFailure(
  errors: readonly AuthFieldError[],
  locale: LocaleCode,
): AuthResponse {
  const first = errors[0] ?? { field: 'body', messageKey: 'auth.validation.bodyInvalid' as const };
  const strings = getAuthStrings(locale);
  return json(400, {
    ok: false,
    error: {
      code: 'VALIDATION_ERROR',
      messageKey: first.messageKey,
      message: strings[first.messageKey],
      details: {
        field: first.field,
        errors: errors.map((item) => ({
          field: item.field,
          messageKey: item.messageKey,
          message: strings[item.messageKey],
        })),
      },
    },
  });
}

function authErrorResponse(error: AuthError, locale: LocaleCode): AuthResponse {
  const details: Record<string, unknown> = {};
  if (error.field !== null) details.field = error.field;
  return errorResponse(
    error.status,
    error.code,
    error.messageKey,
    locale,
    Object.keys(details).length > 0 ? details : undefined,
  );
}

/* -------------------------------------------------------------------------- */
/* Handler                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Handles one account API request. All expected validation, credential,
 * duplicate-account, rate-limit and routing failures are returned as typed
 * JSON responses; only programmer errors (for example a missing database
 * handle) propagate as unexpected exceptions.
 */
export function handleAuthRequest(
  request: AuthRequest,
  deps: AuthRouteDeps,
): AuthResponse {
  const split = splitPath(request.path);
  const method = (request.method ?? 'POST').toUpperCase();
  const parsed = parseBody(request.body);
  const locale = resolveLocale(split, request, parsed.value);

  if (split.route === null || !KNOWN_ROUTES.has(split.route) || split.extra.length > 0) {
    return errorResponse(
      404,
      'NOT_FOUND',
      AUTH_ERROR_MESSAGE_KEYS.NOT_FOUND,
      locale,
    );
  }

  if (method !== 'POST') {
    return errorResponse(
      405,
      'METHOD_NOT_ALLOWED',
      AUTH_ERROR_MESSAGE_KEYS.METHOD_NOT_ALLOWED,
      locale,
      undefined,
      { allow: 'POST' },
    );
  }

  try {
    if (parsed.error !== null) {
      return validationFailure([parsed.error], locale);
    }
    const body = parsed.value as Record<string, unknown>;

    switch (split.route) {
      case 'register': {
        const errors = validateRegistrationInput(body);
        if (errors.length > 0) return validationFailure(errors, locale);

        const guarded = enforceRateLimit(
          deps,
          'registration',
          request,
          body,
        );
        if (guarded.response !== null) return guarded.response;

        const result = registerAccount(deps.db, {
          email: body.email,
          password: body.password,
          displayName: body.displayName,
          ...(body.preferredLanguage === undefined
            ? {}
            : { preferredLanguage: body.preferredLanguage }),
          ...(deps.now === undefined ? {} : { now: deps.now }),
          ...(deps.hashParams === undefined ? {} : { hashParams: deps.hashParams }),
          ipAddress: request.clientKey ?? null,
          userAgent: headerValue(request.headers, 'user-agent') ?? null,
        });
        const strings = getAuthStrings(locale);
        const response = json(
          201,
          {
            ok: true,
            user: serializeUser(result.user),
            session: serializeSession(result.session),
            messageKey: 'auth.register.success',
            message: strings['auth.register.success'],
          },
          { 'set-cookie': buildSessionCookie(result.token) },
        );
        return guarded.decision === null ? response : rateLimitHeaders(response, guarded.decision);
      }

      case 'login': {
        const errors = validateLoginInput(body);
        if (errors.length > 0) return validationFailure(errors, locale);

        const guarded = enforceRateLimit(deps, 'login', request, body);
        if (guarded.response !== null) return guarded.response;

        const result = loginAccount(deps.db, {
          email: body.email,
          password: body.password,
          ...(deps.now === undefined ? {} : { now: deps.now }),
          ipAddress: request.clientKey ?? null,
          userAgent: headerValue(request.headers, 'user-agent') ?? null,
        });
        const strings = getAuthStrings(locale);
        const response = json(
          200,
          {
            ok: true,
            user: serializeUser(result.user),
            session: serializeSession(result.session),
            messageKey: 'auth.login.success',
            message: strings['auth.login.success'],
          },
          { 'set-cookie': buildSessionCookie(result.token) },
        );
        return guarded.decision === null ? response : rateLimitHeaders(response, guarded.decision);
      }

      case 'logout': {
        const token = readCookieToken(request);
        const result = logoutAccount(deps.db, token);
        const strings = getAuthStrings(locale);
        return json(
          200,
          {
            ok: true,
            revoked: result.revoked,
            messageKey: 'auth.logout.success',
            message: strings['auth.logout.success'],
          },
          { 'set-cookie': result.cookie },
        );
      }

      case 'recovery': {
        const errors = validateRecoveryInput(body);
        if (errors.length > 0) return validationFailure(errors, locale);

        const guarded = enforceRateLimit(deps, 'login', request, body);
        if (guarded.response !== null) return guarded.response;

        requestPasswordRecovery(deps.db, { email: body.email }, deps.now === undefined ? {} : { now: deps.now });
        const strings = getAuthStrings(locale);
        const response = json(200, {
          ok: true,
          messageKey: 'auth.recovery.requested',
          message: strings['auth.recovery.requested'],
        });
        return guarded.decision === null ? response : rateLimitHeaders(response, guarded.decision);
      }

      default:
        return errorResponse(404, 'NOT_FOUND', AUTH_ERROR_MESSAGE_KEYS.NOT_FOUND, locale);
    }
  } catch (error) {
    if (error instanceof RateLimitError) {
      return rateLimitResponse(error, locale);
    }
    if (error instanceof AuthError) {
      return authErrorResponse(error, locale);
    }
    return errorResponse(
      500,
      'INTERNAL_ERROR',
      AUTH_ERROR_MESSAGE_KEYS.INTERNAL_ERROR,
      locale,
    );
  }
}

interface Guarded {
  readonly response: AuthResponse | null;
  readonly decision: ReturnType<RateLimiter['check']> | null;
}

function enforceRateLimit(
  deps: AuthRouteDeps,
  endpoint: 'login' | 'registration',
  request: AuthRequest,
  body: Record<string, unknown>,
): Guarded {
  if (deps.limiter === undefined) return { response: null, decision: null };

  const emailKey =
    typeof body.email === 'string' && body.email.trim() !== ''
      ? body.email.trim().toLowerCase()
      : null;
  const clientKey =
    typeof request.clientKey === 'string' && request.clientKey.trim() !== ''
      ? request.clientKey.trim()
      : null;
  const accountKey =
    typeof request.accountKey === 'string' && request.accountKey.trim() !== ''
      ? request.accountKey.trim()
      : emailKey;

  if (clientKey === null && accountKey === null) {
    return { response: null, decision: null };
  }

  const decision = deps.limiter.check(endpoint, {
    ...(clientKey === null ? {} : { clientKey }),
    ...(accountKey === null ? {} : { accountKey }),
  });
  if (decision.allowed) return { response: null, decision };

  // Build the exception from the same decision so the shared 429 renderer stays
  // the single source of rate-limit payloads.
  const error = new RateLimitError(decision);
  throw error;
}
