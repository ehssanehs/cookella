/**
 * Unit tests for the account lifecycle domain services
 * (src/server/domain/auth/accounts.ts): registration, login, logout and
 * password recovery.
 *
 * Every test runs against an in-memory database migrated with the project's
 * real SQL migrations, so the module is exercised against the canonical
 * `users`, `user_preferences`, `sessions` and auth-token/outbox schema.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { runMigrations } from '../src/lib/db/migrator.ts';
import {
  AuthError,
  EMAIL_MAX_LENGTH,
  isAuthError,
  loginAccount,
  logoutAccount,
  registerAccount,
  requestPasswordRecovery,
  validateLoginInput,
  validateRecoveryInput,
  validateRegistrationInput,
} from '../src/server/domain/auth/accounts.ts';
import {
  validateSession,
  SessionRevokedError,
} from '../src/server/domain/auth/session.ts';
import { listOutboxMessages } from '../src/server/domain/auth/tokens.ts';
import { getAuthStrings } from '../src/server/domain/auth/strings.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const FAST_HASH = { N: 1024, r: 8, p: 1 };
const PASSWORD = 'Correct-Horse-Battery-2026!';

function createDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db);
  return db;
}

function register(db, overrides = {}) {
  return registerAccount(db, {
    email: 'sara@example.com',
    password: PASSWORD,
    displayName: 'Sara Cook',
    hashParams: FAST_HASH,
    ...overrides,
  });
}

function countRows(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
}

function sessionRows(db) {
  return db.prepare('SELECT * FROM sessions ORDER BY id ASC').all();
}

function expectAuthError(fn, code, options = {}) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AuthError, `expected AuthError, got ${String(caught)}`);
  assert.ok(isAuthError(caught));
  assert.equal(caught.code, code);
  if (options.status !== undefined) assert.equal(caught.status, options.status);
  if (options.messageKey !== undefined) assert.equal(caught.messageKey, options.messageKey);
  if (options.field !== undefined) assert.equal(caught.field, options.field);
  return caught;
}

/* -------------------------------------------------------------------------- */
/* Registration                                                               */
/* -------------------------------------------------------------------------- */

test('registration succeeds for valid input, stores a hash and opens a session', () => {
  const db = createDb();
  const result = register(db, { email: '  Sara@Example.COM  ', preferredLanguage: 'fa' });

  assert.equal(result.user.email, 'sara@example.com', 'email is trimmed and lower-cased');
  assert.equal(result.user.displayName, 'Sara Cook');
  assert.equal(result.user.role, 'user');
  assert.equal(result.user.status, 'active');
  assert.equal(result.user.preferredLanguage, 'fa');
  assert.ok(Number.isSafeInteger(result.user.id) && result.user.id > 0);

  // Session token is returned once, has the canonical shape and is stored hashed.
  assert.equal(typeof result.token, 'string');
  assert.match(result.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(result.session.token, result.token);
  const rows = sessionRows(db);
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].token_hash, result.token);
  assert.match(String(rows[0].token_hash), /^[0-9a-f]{64}$/);
  assert.equal(rows[0].user_id, result.user.id);

  // The new session validates immediately.
  const authenticated = validateSession(db, result.token);
  assert.equal(authenticated.user.id, result.user.id);
  assert.equal(authenticated.user.email, 'sara@example.com');

  // The stored password is a scrypt hash and never plaintext.
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(result.user.id);
  assert.notEqual(row.password_hash, PASSWORD);
  assert.equal(String(row.password_hash).includes(PASSWORD), false);
  assert.match(String(row.password_hash), /^scrypt\$N=1024,r=8,p=1,l=64\$/);

  // A default preferences row is created with the chosen language.
  const prefs = db.prepare('SELECT * FROM user_preferences WHERE user_id = ?').get(result.user.id);
  assert.equal(prefs.preferred_language, 'fa');
  assert.equal(prefs.measurement_units, 'metric');
  db.close();
});

test('registration rejects a duplicate e-mail with the specific EMAIL_TAKEN code', () => {
  const db = createDb();
  register(db);

  const duplicates = [
    'sara@example.com',
    'SARA@EXAMPLE.COM',
    '  sara@example.com  ',
  ];
  for (const email of duplicates) {
    const error = expectAuthError(
      () => register(db, { email, displayName: 'Another Sara' }),
      'EMAIL_TAKEN',
      { status: 409, messageKey: 'auth.error.emailTaken', field: 'email' },
    );
    assert.equal(error.message, getAuthStrings('en')['auth.error.emailTaken']);
  }

  // No account, session or preference row was added by the rejected attempts.
  assert.equal(countRows(db, 'users'), 1);
  assert.equal(countRows(db, 'sessions'), 1);
  assert.equal(countRows(db, 'user_preferences'), 1);
  db.close();
});

test('registration rejects malformed payloads with typed field validation errors', () => {
  const db = createDb();

  // Whole-body problems.
  for (const bad of [null, undefined, 'text', 42, [], true]) {
    const error = expectAuthError(() => registerAccount(db, bad), 'VALIDATION_ERROR', {
      status: 400,
    });
    assert.equal(error.messageKey, 'auth.validation.bodyInvalid');
    assert.equal(error.field, 'body');
  }

  // Field-level problems resolve to specific dictionary keys.
  const cases = [
    [{ email: '', password: PASSWORD, displayName: 'A' }, 'email', 'auth.validation.emailRequired'],
    [{ email: undefined, password: PASSWORD, displayName: 'A' }, 'email', 'auth.validation.emailRequired'],
    [{ email: 'not-an-email', password: PASSWORD, displayName: 'A' }, 'email', 'auth.validation.emailInvalid'],
    [{ email: 'a b@example.com', password: PASSWORD, displayName: 'A' }, 'email', 'auth.validation.emailInvalid'],
    [{ email: 'a@b', password: PASSWORD, displayName: 'A' }, 'email', 'auth.validation.emailInvalid'],
    [
      { email: `${'a'.repeat(EMAIL_MAX_LENGTH)}@example.com`, password: PASSWORD, displayName: 'A' },
      'email',
      'auth.validation.emailTooLong',
    ],
    [{ email: 'a@example.com', password: '', displayName: 'A' }, 'password', 'auth.validation.passwordRequired'],
    [{ email: 'a@example.com', password: 123, displayName: 'A' }, 'password', 'auth.validation.passwordRequired'],
    [{ email: 'a@example.com', password: 'short', displayName: 'A' }, 'password', 'auth.validation.passwordTooShort'],
    [
      { email: 'a@example.com', password: 'x'.repeat(1025), displayName: 'A' },
      'password',
      'auth.validation.passwordTooLong',
    ],
    [{ email: 'a@example.com', password: PASSWORD, displayName: '' }, 'displayName', 'auth.validation.displayNameRequired'],
    [{ email: 'a@example.com', password: PASSWORD, displayName: 7 }, 'displayName', 'auth.validation.displayNameRequired'],
    [
      { email: 'a@example.com', password: PASSWORD, displayName: 'x'.repeat(101) },
      'displayName',
      'auth.validation.displayNameTooLong',
    ],
    [
      { email: 'a@example.com', password: PASSWORD, displayName: 'A', preferredLanguage: 'de' },
      'preferredLanguage',
      'auth.validation.languageInvalid',
    ],
  ];

  for (const [input, field, messageKey] of cases) {
    const error = expectAuthError(
      () => register(db, input),
      'VALIDATION_ERROR',
      { status: 400, field, messageKey },
    );
    assert.ok(getAuthStrings('en')[error.messageKey], `missing dictionary entry for ${messageKey}`);
  }

  // Multi-field payloads report every problem, and field errors never echo secrets.
  const errors = validateRegistrationInput({
    email: 'bad',
    password: 'short',
    displayName: '',
    preferredLanguage: 'xx',
  });
  assert.deepEqual(
    errors.map((item) => item.field).sort(),
    ['displayName', 'email', 'password', 'preferredLanguage'],
  );
  const secret = 'Never-Echo-This-Password-123!';
  const longSecretError = expectAuthError(
    () => register(db, { email: 'ok@example.com', password: `${secret}${'x'.repeat(1024)}`, displayName: 'Ok' }),
    'VALIDATION_ERROR',
  );
  assert.equal(longSecretError.message.includes(secret), false);

  assert.equal(countRows(db, 'users'), 0);
  assert.equal(countRows(db, 'sessions'), 0);
  db.close();
});

test('registration never allows an untrusted payload to choose the role or status', () => {
  const db = createDb();
  const result = register(db, { role: 'super_admin', status: 'suspended', id: 99 });
  assert.equal(result.user.role, 'user');
  assert.equal(result.user.status, 'active');
  assert.notEqual(result.user.id, 99);
  const row = db.prepare('SELECT role, status FROM users WHERE id = ?').get(result.user.id);
  assert.deepEqual({ ...row }, { role: 'user', status: 'active' });
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Login                                                                      */
/* -------------------------------------------------------------------------- */

test('login succeeds with correct credentials and opens a fresh session', () => {
  const db = createDb();
  register(db);
  const before = countRows(db, 'sessions');

  const result = loginAccount(db, {
    email: '  SARA@example.com ',
    password: PASSWORD,
  });

  assert.equal(result.user.email, 'sara@example.com');
  assert.equal(result.user.displayName, 'Sara Cook');
  assert.match(result.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(countRows(db, 'sessions'), before + 1);

  const authenticated = validateSession(db, result.token);
  assert.equal(authenticated.user.email, 'sara@example.com');
  const row = db.prepare('SELECT last_login_at FROM users WHERE id = ?').get(result.user.id);
  assert.equal(typeof row.last_login_at, 'string');
  assert.ok(row.last_login_at.length > 0);
  db.close();
});

test('login failure never reveals which factor was wrong', () => {
  const db = createDb();
  register(db);
  const sessionsBefore = countRows(db, 'sessions');

  const wrongPassword = expectAuthError(
    () => loginAccount(db, { email: 'sara@example.com', password: 'definitely-wrong' }),
    'INVALID_CREDENTIALS',
    { status: 401, messageKey: 'auth.error.invalidCredentials' },
  );
  const unknownEmail = expectAuthError(
    () => loginAccount(db, { email: 'nobody@example.com', password: PASSWORD }),
    'INVALID_CREDENTIALS',
    { status: 401, messageKey: 'auth.error.invalidCredentials' },
  );
  const unknownEmailWrongPassword = expectAuthError(
    () => loginAccount(db, { email: 'nobody@example.com', password: 'also-wrong' }),
    'INVALID_CREDENTIALS',
    { status: 401, messageKey: 'auth.error.invalidCredentials' },
  );

  // Identical public surface for both factors.
  for (const error of [wrongPassword, unknownEmail, unknownEmailWrongPassword]) {
    assert.equal(error.code, 'INVALID_CREDENTIALS');
    assert.equal(error.status, 401);
    assert.equal(error.messageKey, 'auth.error.invalidCredentials');
    assert.equal(error.message, wrongPassword.message);
    assert.equal(error.field, null);
  }
  assert.equal(wrongPassword.message, getAuthStrings('en')['auth.error.invalidCredentials']);
  // The shared copy names both factors generically and never says which failed.
  assert.equal(wrongPassword.message.includes('e-mail'), true);
  assert.equal(wrongPassword.message.includes('password'), true);

  // Failed logins created no session and did not consume anything.
  assert.equal(countRows(db, 'sessions'), sessionsBefore);
  db.close();
});

test('login refuses inactive accounts only after the password was verified', () => {
  const db = createDb();
  const { user } = register(db);
  db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(user.id);

  // Wrong password still reports generic invalid credentials.
  expectAuthError(
    () => loginAccount(db, { email: 'sara@example.com', password: 'wrong-password' }),
    'INVALID_CREDENTIALS',
    { status: 401 },
  );
  // Correct password on a suspended account reports the disabled state.
  expectAuthError(
    () => loginAccount(db, { email: 'sara@example.com', password: PASSWORD }),
    'ACCOUNT_DISABLED',
    { status: 403, messageKey: 'auth.error.accountDisabled' },
  );
  assert.equal(countRows(db, 'sessions'), 1, 'no session was created for the disabled account');
  db.close();
});

test('login rejects malformed payloads as validation errors', () => {
  const db = createDb();
  register(db);

  assert.equal(validateLoginInput(null)[0].messageKey, 'auth.validation.bodyInvalid');
  assert.equal(validateLoginInput({})[0].messageKey, 'auth.validation.emailRequired');

  const cases = [
    [{ email: 'sara@example.com' }, 'password', 'auth.validation.passwordRequired'],
    [{ email: 'sara@example.com', password: '' }, 'password', 'auth.validation.passwordRequired'],
    [{ password: PASSWORD }, 'email', 'auth.validation.emailRequired'],
    [{ email: 'nope', password: PASSWORD }, 'email', 'auth.validation.emailInvalid'],
  ];
  for (const [input, field, messageKey] of cases) {
    expectAuthError(() => loginAccount(db, input), 'VALIDATION_ERROR', {
      status: 400,
      field,
      messageKey,
    });
  }
  assert.equal(countRows(db, 'sessions'), 1);
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Logout                                                                     */
/* -------------------------------------------------------------------------- */

test('logout clears the session cookie and invalidates the server-side session', () => {
  const db = createDb();
  const registered = register(db);
  assert.equal(validateSession(db, registered.token).user.id, registered.user.id);

  const result = logoutAccount(db, registered.token);
  assert.equal(result.revoked, true);
  // Clear-cookie header: empty value, Max-Age=0, past Expires, hardened flags.
  assert.match(result.cookie, /^cookella_session=;/);
  assert.match(result.cookie, /Max-Age=0/);
  assert.match(result.cookie, /Path=\//);
  assert.match(result.cookie, /HttpOnly/);
  assert.match(result.cookie, /SameSite=Lax/);
  assert.match(result.cookie, /Expires=Thu, 01 Jan 1970/);

  // The server-side row is revoked; the token can no longer authenticate.
  const row = db.prepare('SELECT revoked_at FROM sessions WHERE id = ?').get(registered.session.id);
  assert.equal(typeof row.revoked_at, 'string');
  assert.throws(() => validateSession(db, registered.token), SessionRevokedError);

  // Logout is idempotent and non-enumerating for unknown/malformed tokens.
  const second = logoutAccount(db, registered.token);
  assert.equal(second.revoked, false);
  assert.match(second.cookie, /Max-Age=0/);
  for (const token of ['unknown-token', '', null, undefined, 42, 'x'.repeat(500)]) {
    const resultUnknown = logoutAccount(db, token);
    assert.equal(resultUnknown.revoked, false);
    assert.match(resultUnknown.cookie, /^cookella_session=;/);
  }
  db.close();
});

test('logout only revokes the presented session, not other sessions of the account', () => {
  const db = createDb();
  const registered = register(db);
  const secondLogin = loginAccount(db, { email: 'sara@example.com', password: PASSWORD });

  assert.equal(logoutAccount(db, registered.token).revoked, true);
  assert.equal(validateSession(db, secondLogin.token).user.id, registered.user.id);
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Password recovery                                                          */
/* -------------------------------------------------------------------------- */

test('recovery request creates exactly one outbox record for an active account', () => {
  const db = createDb();
  const registered = register(db);
  assert.equal(listOutboxMessages(db).length, 0);

  const result = requestPasswordRecovery(db, { email: '  SARA@example.com ' });
  assert.equal(result.accepted, true);
  assert.equal(result.messageKey, 'auth.recovery.requested');
  assert.equal(typeof result.outboxId, 'string');

  const messages = listOutboxMessages(db);
  assert.equal(messages.length, 1);
  const message = messages[0];
  assert.equal(message.id, result.outboxId);
  assert.equal(message.type, 'password_recovery');
  assert.equal(message.recipient, 'sara@example.com');
  assert.equal(message.userId, String(registered.user.id));
  assert.equal(message.status, 'pending');
  assert.equal(message.deliveredAt, null);
  // The raw recovery token is delivered only via the local outbox body and
  // never stored in plaintext in the token row.
  assert.match(message.body, /[A-Za-z0-9_-]{43}/);
  const tokenRow = db.prepare('SELECT * FROM auth_tokens WHERE id = ?').get(message.tokenId);
  assert.equal(String(tokenRow.token_hash).length, 64);
  assert.equal(JSON.stringify(tokenRow).includes(message.body.match(/[A-Za-z0-9_-]{43}/)[0]), false);
  db.close();
});

test('recovery request for an unknown e-mail is accepted identically and writes nothing', () => {
  const db = createDb();
  register(db);

  const known = requestPasswordRecovery(db, { email: 'sara@example.com' });
  const beforeOutbox = listOutboxMessages(db).length;

  const unknown = requestPasswordRecovery(db, { email: 'nobody@example.com' });
  assert.deepEqual(
    { accepted: unknown.accepted, messageKey: unknown.messageKey },
    { accepted: known.accepted, messageKey: known.messageKey },
  );
  assert.equal(unknown.outboxId, null);
  assert.equal(listOutboxMessages(db).length, beforeOutbox, 'unknown e-mail must not add an outbox row');
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM auth_tokens').get().n,
    1,
    'unknown e-mail must not issue a recovery token',
  );

  // A suspended account is treated like an unknown address.
  const { user } = register(db, { email: 'disabled@example.com', displayName: 'Disabled' });
  db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(user.id);
  const disabled = requestPasswordRecovery(db, { email: 'disabled@example.com' });
  assert.equal(disabled.accepted, true);
  assert.equal(disabled.outboxId, null);
  assert.equal(listOutboxMessages(db).length, beforeOutbox);
  db.close();
});

test('recovery request validates malformed payloads and never accepts injection attempts', () => {
  const db = createDb();
  register(db);

  for (const bad of [null, undefined, [], 'x', 42]) {
    expectAuthError(() => requestPasswordRecovery(db, bad), 'VALIDATION_ERROR', {
      status: 400,
      messageKey: 'auth.validation.bodyInvalid',
    });
  }
  for (const email of ['', 'not-an-email', 'a@b', 'a b@example.com', 'a@b\nBcc: x@y.z']) {
    const error = expectAuthError(
      () => requestPasswordRecovery(db, { email }),
      'VALIDATION_ERROR',
      { status: 400, field: 'email' },
    );
    assert.ok(getAuthStrings('en')[error.messageKey]);
  }
  assert.equal(listOutboxMessages(db).length, 0);
  assert.equal(validateRecoveryInput({}).length, 1);
  db.close();
});

test('every raised AuthError carries a dictionary key that exists in both locales', () => {
  const db = createDb();
  const errors = [];
  const capture = (fn) => {
    try {
      fn();
    } catch (error) {
      errors.push(error);
    }
  };
  capture(() => registerAccount(db, null));
  capture(() => register(db, { email: 'bad' }));
  capture(() => loginAccount(db, { email: 'x@example.com', password: 'wrong' }));
  register(db);
  capture(() => register(db));
  capture(() => loginAccount(db, { email: 'sara@example.com', password: 'wrong-password' }));
  capture(() => requestPasswordRecovery(db, { email: 'bad' }));

  assert.ok(errors.length >= 6);
  for (const error of errors) {
    assert.ok(error instanceof AuthError);
    for (const locale of ['en', 'fa']) {
      const message = getAuthStrings(locale)[error.messageKey];
      assert.equal(typeof message, 'string', `${error.messageKey} missing in ${locale}`);
      assert.ok(message.length > 0);
    }
    assert.equal(error.message, getAuthStrings('en')[error.messageKey]);
  }
  db.close();
});
