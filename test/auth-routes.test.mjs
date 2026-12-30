/**
 * Route-handler unit tests for the account API
 * (src/server/domain/auth/routes.ts).
 *
 * Covers HTTP-level behaviour only: status codes, typed error envelopes,
 * localized dictionary messages, Set-Cookie plumbing, validation failures,
 * rate-limit hooks and the non-disclosure guarantees of login and recovery.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { runMigrations } from '../src/lib/db/migrator.ts';
import {
  AUTH_ERROR_CODES,
  AUTH_ERROR_MESSAGE_KEYS,
  AUTH_MESSAGE_KEYS,
  AUTH_STRINGS,
  getAuthStrings,
} from '../src/server/domain/auth/strings.ts';
import { handleAuthRequest } from '../src/server/domain/auth/routes.ts';
import { validateSession } from '../src/server/domain/auth/session.ts';
import { listOutboxMessages } from '../src/server/domain/auth/tokens.ts';
import { RateLimiter } from '../src/server/domain/security/rate-limit.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const FAST_HASH = { N: 1024, r: 8, p: 1 };
const PASSWORD = 'Correct-Horse-Battery-2026!';
const EMAIL = 'sara@example.com';

function createDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db);
  return db;
}

function makeDeps(overrides = {}) {
  const db = createDb();
  return {
    db,
    deps: { db, hashParams: FAST_HASH, ...overrides },
  };
}

function call(deps, request) {
  const response = handleAuthRequest(
    { method: 'POST', headers: { 'accept-language': 'en' }, clientKey: '203.0.113.9', ...request },
    deps,
  );
  return {
    ...response,
    json() {
      return JSON.parse(response.body);
    },
  };
}

function registerPayload(overrides = {}) {
  return {
    email: EMAIL,
    password: PASSWORD,
    displayName: 'Sara Cook',
    ...overrides,
  };
}

function cookieValue(setCookieHeader) {
  const match = /^cookella_session=([^;]*)/.exec(setCookieHeader ?? '');
  return match === null ? null : match[1];
}

function countRows(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
}

function assertErrorEnvelope(body, code, messageKey) {
  assert.equal(body.ok, false);
  assert.equal(body.error.code, code);
  assert.equal(body.error.messageKey, messageKey);
  assert.equal(typeof body.error.message, 'string');
  assert.ok(body.error.message.length > 0);
  assert.ok(AUTH_MESSAGE_KEYS.includes(messageKey), `unknown message key ${messageKey}`);
  assert.equal(body.error.message, getAuthStrings('en')[messageKey]);
}

/* -------------------------------------------------------------------------- */
/* Registration route                                                         */
/* -------------------------------------------------------------------------- */

test('POST /auth/register creates an account, sets a session cookie and returns 201', () => {
  const { db, deps } = makeDeps();
  const response = call(deps, {
    path: '/api/auth/register',
    body: registerPayload({ email: '  SARA@Example.com ', preferredLanguage: 'fa' }),
  });

  assert.equal(response.status, 201);
  assert.match(response.headers['content-type'], /^application\/json/);
  assert.equal(response.headers['cache-control'], 'no-store');

  const body = response.json();
  assert.equal(body.ok, true);
  assert.equal(body.user.email, 'sara@example.com');
  assert.equal(body.user.displayName, 'Sara Cook');
  assert.equal(body.user.preferredLanguage, 'fa');
  assert.equal(body.messageKey, 'auth.register.success');
  assert.equal(body.message, getAuthStrings('en')['auth.register.success']);
  assert.equal('password' in body, false);
  assert.equal('passwordHash' in body, false);
  assert.equal('token' in body, false, 'raw token must travel only in the cookie');

  // Cookie attributes and server-side session.
  const setCookie = response.headers['set-cookie'];
  assert.match(setCookie, /^cookella_session=[A-Za-z0-9_-]{43};/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Path=\//);
  const token = cookieValue(setCookie);
  const authenticated = validateSession(db, token);
  assert.equal(authenticated.user.email, 'sara@example.com');
  assert.equal(authenticated.session.userId, body.user.id);
  db.close();
});

test('POST /auth/register rejects a duplicate e-mail with 409 EMAIL_TAKEN', () => {
  const { db, deps } = makeDeps();
  call(deps, { path: '/auth/register', body: registerPayload() });

  for (const email of [EMAIL, 'SARA@EXAMPLE.COM', '  Sara@Example.com  ']) {
    const response = call(deps, { path: '/auth/register', body: registerPayload({ email }) });
    assert.equal(response.status, 409);
    const body = response.json();
    assertErrorEnvelope(body, 'EMAIL_TAKEN', 'auth.error.emailTaken');
    assert.equal(body.error.details.field, 'email');
    assert.equal(response.headers['set-cookie'], undefined);
  }
  assert.equal(countRows(db, 'users'), 1);
  assert.equal(countRows(db, 'sessions'), 1);
  db.close();
});

test('POST /auth/register rejects malformed payloads with 400 VALIDATION_ERROR', () => {
  const { db, deps } = makeDeps();

  const malformedBodies = [
    ['not json at all', { field: 'body', messageKey: 'auth.validation.bodyInvalid' }],
    ['{ "email": ', { field: 'body', messageKey: 'auth.validation.bodyInvalid' }],
    ['[]', { field: 'body', messageKey: 'auth.validation.bodyInvalid' }],
    ['"a string"', { field: 'body', messageKey: 'auth.validation.bodyInvalid' }],
    [JSON.stringify({}), { field: 'email', messageKey: 'auth.validation.emailRequired' }],
    [
      JSON.stringify({ email: 'sara@example.com' }),
      { field: 'password', messageKey: 'auth.validation.passwordRequired' },
    ],
    [
      JSON.stringify({ email: 'sara@example.com', password: PASSWORD }),
      { field: 'displayName', messageKey: 'auth.validation.displayNameRequired' },
    ],
    [
      JSON.stringify({ email: 'nope', password: PASSWORD, displayName: 'Sara' }),
      { field: 'email', messageKey: 'auth.validation.emailInvalid' },
    ],
    [
      JSON.stringify({ email: 'sara@example.com', password: 'short', displayName: 'Sara' }),
      { field: 'password', messageKey: 'auth.validation.passwordTooShort' },
    ],
    [
      JSON.stringify({ email: 'sara@example.com', password: PASSWORD, displayName: 'Sara', preferredLanguage: 'xx' }),
      { field: 'preferredLanguage', messageKey: 'auth.validation.languageInvalid' },
    ],
    [
      JSON.stringify({ email: 42, password: 42, displayName: 42 }),
      { field: 'email', messageKey: 'auth.validation.emailInvalid' },
    ],
  ];

  for (const [raw, expected] of malformedBodies) {
    const response = call(deps, { path: '/api/auth/register', body: raw });
    assert.equal(response.status, 400, `expected 400 for ${String(raw)}`);
    const body = response.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'VALIDATION_ERROR');
    assert.equal(typeof body.error.message, 'string');
    assert.equal(body.error.message, getAuthStrings('en')[body.error.messageKey]);
    assert.equal(body.error.messageKey, expected.messageKey, JSON.stringify(raw));
    assert.equal(body.error.details.field, expected.field, JSON.stringify(raw));
    assert.ok(Array.isArray(body.error.details.errors));
    for (const detail of body.error.details.errors) {
      assert.ok(AUTH_MESSAGE_KEYS.includes(detail.messageKey));
      assert.equal(detail.message, getAuthStrings('en')[detail.messageKey]);
    }
    assert.equal(response.headers['set-cookie'], undefined);
  }

  // Non-string, null and array bodies are malformed too.
  for (const body of [null, 42, [], true, { email: [], password: {}, displayName: [] }]) {
    const response = call(deps, { path: '/api/auth/register', body });
    assert.equal(response.status, 400);
    assert.equal(response.json().error.code, 'VALIDATION_ERROR');
  }
  assert.equal(countRows(db, 'users'), 0);
  db.close();
});

test('oversized request bodies are rejected as validation errors', () => {
  const { db, deps } = makeDeps();
  const huge = JSON.stringify({
    email: EMAIL,
    password: PASSWORD,
    displayName: 'x'.repeat(20_000),
  });
  const response = call(deps, { path: '/auth/register', body: huge });
  assert.equal(response.status, 400);
  assert.equal(response.json().error.code, 'VALIDATION_ERROR');
  assert.equal(countRows(db, 'users'), 0);
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Login route                                                                */
/* -------------------------------------------------------------------------- */

test('POST /auth/login succeeds with correct credentials and sets a session cookie', () => {
  const { db, deps } = makeDeps();
  call(deps, { path: '/auth/register', body: registerPayload() });
  const sessionsBefore = countRows(db, 'sessions');

  const response = call(deps, {
    path: '/api/auth/login',
    body: { email: '  SARA@example.com ', password: PASSWORD },
  });
  assert.equal(response.status, 200);
  const body = response.json();
  assert.equal(body.ok, true);
  assert.equal(body.user.email, EMAIL);
  assert.equal(body.messageKey, 'auth.login.success');
  assert.equal(body.message, getAuthStrings('en')['auth.login.success']);
  assert.equal('token' in body, false);
  assert.match(response.headers['set-cookie'], /^cookella_session=[A-Za-z0-9_-]{43};/);
  assert.equal(countRows(db, 'sessions'), sessionsBefore + 1);

  const session = validateSession(db, cookieValue(response.headers['set-cookie']));
  assert.equal(session.user.email, EMAIL);
  db.close();
});

test('POST /auth/login fails with the same non-revealing error for wrong password and unknown e-mail', () => {
  const { db, deps } = makeDeps();
  call(deps, { path: '/auth/register', body: registerPayload() });
  const sessionsBefore = countRows(db, 'sessions');

  const wrong = call(deps, {
    path: '/auth/login',
    body: { email: EMAIL, password: 'wrong-password' },
  });
  const unknown = call(deps, {
    path: '/auth/login',
    body: { email: 'nobody@example.com', password: PASSWORD },
  });
  const unknownWrong = call(deps, {
    path: '/auth/login',
    body: { email: 'nobody@example.com', password: 'wrong-password' },
  });

  for (const response of [wrong, unknown, unknownWrong]) {
    assert.equal(response.status, 401);
    assert.equal(response.headers['set-cookie'], undefined);
    const body = response.json();
    assertErrorEnvelope(body, 'INVALID_CREDENTIALS', 'auth.error.invalidCredentials');
    assert.equal(body.error.field, undefined);
    assert.equal(JSON.stringify(body).includes('email'), false);
    assert.equal(JSON.stringify(body).includes('e-mail'), true);
  }
  // Byte-identical response bodies for all three failure modes.
  assert.equal(wrong.body, unknown.body);
  assert.equal(wrong.body, unknownWrong.body);
  assert.equal(countRows(db, 'sessions'), sessionsBefore);
  db.close();
});

test('POST /auth/login rejects malformed payloads with 400 before touching credentials', () => {
  const { db, deps } = makeDeps();
  call(deps, { path: '/auth/register', body: registerPayload() });

  const cases = [
    ['{bad json', 'auth.validation.bodyInvalid', 'body'],
    [JSON.stringify({}), 'auth.validation.emailRequired', 'email'],
    [JSON.stringify({ email: EMAIL }), 'auth.validation.passwordRequired', 'password'],
    [JSON.stringify({ email: 'not-an-email', password: PASSWORD }), 'auth.validation.emailInvalid', 'email'],
    [JSON.stringify({ email: EMAIL, password: 123 }), 'auth.validation.passwordRequired', 'password'],
  ];
  for (const [raw, messageKey, field] of cases) {
    const response = call(deps, { path: '/auth/login', body: raw });
    assert.equal(response.status, 400);
    const body = response.json();
    assert.equal(body.error.code, 'VALIDATION_ERROR');
    assert.equal(body.error.messageKey, messageKey);
    assert.equal(body.error.details.field, field);
    assert.equal(body.error.message, getAuthStrings('en')[messageKey]);
    assert.equal(response.headers['set-cookie'], undefined);
  }
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Logout route                                                               */
/* -------------------------------------------------------------------------- */

test('POST /auth/logout clears the cookie and invalidates the server-side session', () => {
  const { db, deps } = makeDeps();
  const registered = call(deps, { path: '/auth/register', body: registerPayload() });
  const cookie = registered.headers['set-cookie'];
  const token = cookieValue(cookie);
  assert.equal(validateSession(db, token).user.email, EMAIL);

  const response = call(deps, {
    path: '/api/auth/logout',
    body: undefined,
    cookie: `theme=light; cookella_session=${token}; lang=en`,
  });
  assert.equal(response.status, 200);
  const body = response.json();
  assert.equal(body.ok, true);
  assert.equal(body.revoked, true);
  assert.equal(body.messageKey, 'auth.logout.success');
  assert.equal(body.message, getAuthStrings('en')['auth.logout.success']);

  const cleared = response.headers['set-cookie'];
  assert.match(cleared, /^cookella_session=;/);
  assert.match(cleared, /Max-Age=0/);
  assert.match(cleared, /Expires=Thu, 01 Jan 1970/);
  assert.match(cleared, /HttpOnly/);
  assert.match(cleared, /SameSite=Lax/);

  // Server-side session is no longer valid.
  assert.throws(() => validateSession(db, token));
  const row = db.prepare('SELECT revoked_at FROM sessions WHERE id = ?').get(registered.json().session.id);
  assert.equal(typeof row.revoked_at, 'string');

  // No cookie / unknown cookie still returns 200 and clears the cookie.
  for (const request of [
    { path: '/auth/logout' },
    { path: '/auth/logout', cookie: 'cookella_session=not-a-real-token' },
    { path: '/auth/logout', cookie: null },
  ]) {
    const second = call(deps, request);
    assert.equal(second.status, 200);
    assert.equal(second.json().ok, true);
    assert.equal(typeof second.json().revoked, 'boolean');
    assert.match(second.headers['set-cookie'], /Max-Age=0/);
  }
  db.close();
});

test('logout accepts the session cookie from a Headers-style record as well', () => {
  const { db, deps } = makeDeps();
  const registered = call(deps, { path: '/auth/register', body: registerPayload() });
  const token = cookieValue(registered.headers['set-cookie']);

  const response = call(deps, {
    path: '/auth/logout',
    headers: { cookie: `other=x; cookella_session=${token}`, 'accept-language': 'en' },
  });
  assert.equal(response.status, 200);
  assert.equal(response.json().revoked, true);
  assert.throws(() => validateSession(db, token));
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Recovery route                                                             */
/* -------------------------------------------------------------------------- */

test('POST /auth/recovery creates an outbox record for known accounts', () => {
  const { db, deps } = makeDeps();
  call(deps, { path: '/auth/register', body: registerPayload() });
  assert.equal(listOutboxMessages(db).length, 0);

  const response = call(deps, { path: '/api/auth/recovery', body: { email: ' SARA@example.com ' } });
  assert.equal(response.status, 200);
  const body = response.json();
  assert.equal(body.ok, true);
  assert.equal(body.messageKey, 'auth.recovery.requested');
  assert.equal(body.message, getAuthStrings('en')['auth.recovery.requested']);
  assert.equal('outboxId' in body, false, 'internal delivery details must not leak');
  assert.equal('token' in body, false);
  assert.equal(response.headers['set-cookie'], undefined);

  const messages = listOutboxMessages(db);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'password_recovery');
  assert.equal(messages[0].recipient, EMAIL);
  db.close();
});

test('POST /auth/recovery never discloses whether an unknown e-mail exists', () => {
  const { db, deps } = makeDeps();
  call(deps, { path: '/auth/register', body: registerPayload() });

  const known = call(deps, { path: '/auth/recovery', body: { email: EMAIL } });
  const outboxAfterKnown = listOutboxMessages(db).length;
  const tokensAfterKnown = countRows(db, 'auth_tokens');

  const unknown = call(deps, { path: '/auth/recovery', body: { email: 'nobody@example.com' } });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body, known.body, 'response body must be byte-identical');
  assert.equal(unknown.headers['cache-control'], 'no-store');
  assert.equal(unknown.headers['set-cookie'], undefined);

  // Nothing was written or issued for the unknown address.
  assert.equal(listOutboxMessages(db).length, outboxAfterKnown);
  assert.equal(countRows(db, 'auth_tokens'), tokensAfterKnown);

  // Malformed addresses are still rejected as validation errors (400), not
  // silently treated as unknown accounts.
  for (const email of ['', 'not-an-email', 'a@b']) {
    const response = call(deps, { path: '/auth/recovery', body: { email } });
    assert.equal(response.status, 400);
    assert.equal(response.json().error.code, 'VALIDATION_ERROR');
  }
  for (const raw of ['{bad', '[]', JSON.stringify({}), JSON.stringify({ email: 5 })]) {
    const response = call(deps, { path: '/auth/recovery', body: raw });
    assert.equal(response.status, 400);
    assert.equal(response.json().error.code, 'VALIDATION_ERROR');
  }
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Localization and error dictionary                                          */
/* -------------------------------------------------------------------------- */

test('errors are localized from the path prefix, explicit locale or Accept-Language', () => {
  const { db, deps } = makeDeps();
  call(deps, { path: '/auth/register', body: registerPayload() });

  const faStrings = getAuthStrings('fa');
  const duplicateFa = call(deps, {
    path: '/fa/api/auth/register',
    body: registerPayload(),
    headers: { 'accept-language': 'en' },
  });
  assert.equal(duplicateFa.status, 409);
  const faBody = duplicateFa.json();
  assert.equal(faBody.error.code, 'EMAIL_TAKEN');
  assert.equal(faBody.error.messageKey, 'auth.error.emailTaken');
  assert.equal(faBody.error.message, faStrings['auth.error.emailTaken']);
  assert.match(faBody.error.message, /[\u0600-\u06FF]/);

  const faValidation = call(deps, {
    path: '/auth/register',
    body: JSON.stringify({ email: 'bad', password: 'x', displayName: '' }),
    headers: { 'accept-language': 'fa-IR,fa;q=0.9,en;q=0.5' },
  });
  assert.equal(faValidation.status, 400);
  assert.equal(faValidation.json().error.message, faStrings['auth.validation.emailInvalid']);

  const explicitLocale = call(deps, {
    path: '/auth/login',
    body: { email: EMAIL, password: 'wrong-password' },
    locale: 'fa',
  });
  assert.equal(explicitLocale.json().error.message, faStrings['auth.error.invalidCredentials']);

  const english = call(deps, {
    path: '/en/auth/login',
    body: { email: EMAIL, password: 'wrong-password' },
  });
  assert.equal(english.json().error.message, getAuthStrings('en')['auth.error.invalidCredentials']);

  const unknownLocale = call(deps, {
    path: '/auth/login',
    body: { email: EMAIL, password: 'wrong-password' },
    locale: 'zz',
  });
  assert.equal(unknownLocale.json().error.message, getAuthStrings('en')['auth.error.invalidCredentials']);
  db.close();
});

test('every auth error code maps to a dictionary key visible in a route response', () => {
  assert.deepEqual(Object.keys(AUTH_ERROR_MESSAGE_KEYS).sort(), [...AUTH_ERROR_CODES].sort());
  for (const locale of ['en', 'fa']) {
    const strings = AUTH_STRINGS[locale];
    assert.ok(strings, `missing dictionary for ${locale}`);
    assert.deepEqual(
      Object.keys(strings).sort(),
      [...AUTH_MESSAGE_KEYS].sort(),
      `${locale} dictionary must define exactly the declared keys`,
    );
    for (const key of AUTH_MESSAGE_KEYS) {
      assert.equal(typeof strings[key], 'string', `${locale}:${key}`);
      assert.ok(strings[key].trim().length > 0, `${locale}:${key} must not be empty`);
    }
    for (const code of AUTH_ERROR_CODES) {
      const key = AUTH_ERROR_MESSAGE_KEYS[code];
      assert.ok(AUTH_MESSAGE_KEYS.includes(key), `${code} -> ${key}`);
      assert.ok(strings[key].length > 0, `${locale}:${code}`);
    }
  }

  // Every error message resolves through a real route response, in both
  // locales, and the response message equals the dictionary entry.
  const { db, deps } = makeDeps();
  call(deps, { path: '/auth/register', body: registerPayload() });
  const responses = [
    call(deps, { path: '/en/auth/register', body: '{"bad":' }),
    call(deps, { path: '/en/auth/register', body: registerPayload() }),
    call(deps, { path: '/en/auth/login', body: { email: EMAIL, password: 'wrong-password' } }),
    call(deps, { path: '/en/auth/nope', body: {} }),
    call(deps, { path: '/en/auth/login', method: 'GET', body: {} }),
    call(deps, { path: '/fa/auth/register', body: '{"bad":' }),
    call(deps, { path: '/fa/auth/register', body: registerPayload() }),
    call(deps, { path: '/fa/auth/login', body: { email: EMAIL, password: 'wrong-password' } }),
    call(deps, { path: '/fa/auth/nope', body: {} }),
    call(deps, { path: '/fa/auth/login', method: 'GET', body: {} }),
  ];
  const seen = new Set();
  for (const response of responses) {
    const body = response.json();
    assert.ok(body.error, 'expected an error body');
    assert.ok(AUTH_ERROR_CODES.includes(body.error.code));
    if (body.error.code === 'VALIDATION_ERROR') {
      // Validation errors resolve to the specific field-level key, and the
      // generic validation key is always reserved for the code.
      assert.equal(AUTH_ERROR_MESSAGE_KEYS.VALIDATION_ERROR, 'auth.error.validation');
    } else {
      assert.equal(AUTH_ERROR_MESSAGE_KEYS[body.error.code], body.error.messageKey);
    }
    assert.ok(AUTH_MESSAGE_KEYS.includes(body.error.messageKey));
    const locale = response === responses[0] || response === responses[1] || response === responses[2] ||
      response === responses[3] || response === responses[4] ? 'en' : 'fa';
    const strings = getAuthStrings(locale);
    assert.equal(body.error.message, strings[body.error.messageKey]);
    seen.add(body.error.code);
    if (body.error.details?.errors) {
      for (const detail of body.error.details.errors) {
        assert.ok(AUTH_MESSAGE_KEYS.includes(detail.messageKey));
        assert.equal(detail.message, strings[detail.messageKey]);
      }
    }
  }
  for (const code of ['VALIDATION_ERROR', 'EMAIL_TAKEN', 'INVALID_CREDENTIALS', 'NOT_FOUND', 'METHOD_NOT_ALLOWED']) {
    assert.ok(seen.has(code), `route responses should exercise ${code}`);
  }

  // Persian error copy is written in Persian; English error copy is not.
  const persian = /[\u0600-\u06FF]/;
  for (const key of AUTH_MESSAGE_KEYS) {
    if (key.startsWith('auth.error.') || key.startsWith('auth.validation.')) {
      assert.match(AUTH_STRINGS.fa[key], persian, `fa:${key} should be Persian`);
      assert.equal(persian.test(AUTH_STRINGS.en[key]), false, `en:${key} should be English`);
    }
  }
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Routing, methods and rate limiting                                         */
/* -------------------------------------------------------------------------- */

test('unknown routes return 404 and non-POST methods return 405 with Allow', () => {
  const { db, deps } = makeDeps();
  for (const path of ['/auth', '/auth/unknown', '/auth/login/extra', '/not-auth/login', '/api/auth/register/extra']) {
    const response = call(deps, { path, body: {} });
    assert.equal(response.status, 404, path);
    const body = response.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'NOT_FOUND');
    assert.equal(body.error.messageKey, 'auth.error.notFound');
    assert.equal(body.error.message, getAuthStrings('en')['auth.error.notFound']);
  }

  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
    for (const route of ['register', 'login', 'logout', 'recovery']) {
      const response = call(deps, { method, path: `/auth/${route}`, body: {} });
      assert.equal(response.status, 405, `${method} ${route}`);
      assert.equal(response.headers.allow, 'POST');
      const body = response.json();
      assert.equal(body.error.code, 'METHOD_NOT_ALLOWED');
      assert.equal(body.error.messageKey, 'auth.error.methodNotAllowed');
      assert.equal(body.error.message, getAuthStrings('en')['auth.error.methodNotAllowed']);
    }
  }
  assert.equal(countRows(db, 'users'), 0);
  db.close();
});

test('rate-limit hooks reject exhausted registration buckets with 429 RATE_LIMITED', () => {
  const db = createDb();
  const limiter = new RateLimiter({
    policy: {
      registration: {
        client: { capacity: 1, refillPerSecond: 0.001 },
        account: { capacity: 1, refillPerSecond: 0.001 },
      },
      login: {
        client: { capacity: 1, refillPerSecond: 0.001 },
        account: { capacity: 1, refillPerSecond: 0.001 },
      },
    },
  });
  const deps = { db, hashParams: FAST_HASH, limiter };

  const first = call(deps, {
    path: '/auth/register',
    body: registerPayload(),
    clientKey: '198.51.100.7',
  });
  assert.equal(first.status, 201);
  assert.equal(typeof first.headers['ratelimit-remaining'], 'string');

  const second = call(deps, {
    path: '/auth/register',
    body: registerPayload({ email: 'other@example.com' }),
    clientKey: '198.51.100.7',
  });
  assert.equal(second.status, 429);
  const body = second.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'RATE_LIMITED');
  assert.equal(body.error.messageKey, 'auth.error.rateLimited');
  assert.equal(body.error.message, getAuthStrings('en')['auth.error.rateLimited']);
  assert.equal(typeof body.error.details.retryAfterSeconds, 'number');
  assert.ok(Number(second.headers['retry-after']) >= 1);
  assert.equal(second.headers['ratelimit-remaining'], '0');
  assert.equal(countRows(db, 'users'), 1, 'rejected request must not create an account');

  // A different client is isolated from the exhausted bucket.
  const otherClient = call(deps, {
    path: '/auth/register',
    body: registerPayload({ email: 'other@example.com' }),
    clientKey: '198.51.100.8',
  });
  assert.equal(otherClient.status, 201);

  // Login endpoint uses its own buckets.
  const badLogin = call(deps, {
    path: '/auth/login',
    body: { email: EMAIL, password: 'wrong-password' },
    clientKey: '198.51.100.7',
  });
  assert.equal(badLogin.status, 401);
  const limitedLogin = call(deps, {
    path: '/auth/login',
    body: { email: EMAIL, password: 'wrong-password' },
    clientKey: '198.51.100.7',
  });
  assert.equal(limitedLogin.status, 429);
  assert.equal(limitedLogin.json().error.code, 'RATE_LIMITED');
  db.close();
});

test('recovery is rate limited through the login endpoint buckets', () => {
  const db = createDb();
  const limiter = new RateLimiter({
    policy: {
      login: {
        client: { capacity: 1, refillPerSecond: 0.001 },
        account: { capacity: 5, refillPerSecond: 0.001 },
      },
    },
  });
  const deps = { db, hashParams: FAST_HASH, limiter };

  const first = call(deps, {
    path: '/auth/recovery',
    body: { email: EMAIL },
    clientKey: '192.0.2.1',
  });
  assert.equal(first.status, 200);
  const second = call(deps, {
    path: '/auth/recovery',
    body: { email: EMAIL },
    clientKey: '192.0.2.1',
  });
  assert.equal(second.status, 429);
  assert.equal(second.json().error.code, 'RATE_LIMITED');
  db.close();
});
