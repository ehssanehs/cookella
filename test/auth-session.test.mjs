/**
 * Tests for server-side sessions and shared authorization guards
 * (src/server/domain/auth/session.ts).
 *
 * Covers:
 *  - login creates a session row (digest only), updates last_login_at, and
 *    failed logins write nothing;
 *  - logout invalidates the session and later use of the token fails;
 *  - expired sessions are rejected with a typed `SessionExpiredError`;
 *  - rotation issues a new token and retires the old one;
 *  - role guards allow and deny representative actions for every admin role;
 *  - ownership guards deny another user's private resources;
 *  - session tokens are 256-bit opaque random values, not derived from user
 *    data;
 *  - httpOnly cookie plumbing helpers and request extraction.
 *
 * Every test runs against an in-memory database migrated with the project's
 * real SQL migrations, so the module is exercised against the canonical
 * `sessions` / `users` schema.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { runMigrations } from '../src/lib/db/migrator.ts';
import { hashPasswordSync } from '../src/server/domain/auth/passwords.ts';
import {
  ADMIN_ROLES,
  ROLE_PERMISSIONS,
  hasAdminPermission,
} from '../src/server/domain/admin/permissions.ts';
import {
  ADMIN_CONSOLE_ROLES,
  AccountDisabledError,
  AuthorizationError,
  DEFAULT_SESSION_TTL_SECONDS,
  ForbiddenError,
  InvalidCredentialsError,
  MAX_SESSION_TTL_SECONDS,
  OwnershipError,
  SESSION_COOKIE_NAME,
  SESSION_TOKEN_BYTES,
  SESSION_TOKEN_LENGTH,
  SESSION_TOKEN_PATTERN,
  SESSIONS_TABLE,
  SessionError,
  SessionExpiredError,
  SessionMissingError,
  SessionNotFoundError,
  SessionRevokedError,
  SessionTokenFormatError,
  SessionUserNotFoundError,
  UnauthenticatedError,
  assertSessionToken,
  buildClearSessionCookie,
  buildSessionCookie,
  canAccessOwnedResource,
  createSession,
  ensureSessionSchema,
  getSessionFromCookieHeader,
  getSessionFromRequest,
  hasPermission,
  isActorLike,
  isAuthorizationError,
  isSessionError,
  isSessionToken,
  login,
  logout,
  logoutAllForUser,
  readSessionCookie,
  readSessionTokenFromRequest,
  requireAdmin,
  requireOwnership,
  requireOwnershipOf,
  requirePermission,
  requireRole,
  requireUser,
  rotateSession,
  sameUserIdentity,
  serializeCookie,
  validateSession,
  validateSessionFromCookieHeader,
  validateSessionFromRequest,
} from '../src/server/domain/auth/session.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const FAST_HASH = { N: 1024, r: 8, p: 1 };
const PASSWORD = 'correct horse battery staple';
const START_ISO = '2026-05-01T10:00:00.000Z';

function createDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db);
  return db;
}

function insertUser(db, overrides = {}) {
  const user = {
    email: 'alice@cookella.test',
    displayName: 'Alice Cook',
    role: 'user',
    status: 'active',
    preferredLanguage: 'en',
    password: PASSWORD,
    ...overrides,
  };
  const result = db
    .prepare(
      `INSERT INTO users
         (email, password_hash, display_name, role, status, preferred_language)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      user.email,
      hashPasswordSync(user.password, FAST_HASH),
      user.displayName,
      user.role,
      user.status,
      user.preferredLanguage,
    );
  return { ...user, id: Number(result.lastInsertRowid) };
}

function makeClock(iso = START_ISO) {
  let current = new Date(iso);
  return {
    now: () => new Date(current.getTime()),
    set(nextIso) {
      current = new Date(nextIso);
    },
    advanceSeconds(seconds) {
      current = new Date(current.getTime() + seconds * 1000);
    },
  };
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sessionRows(db) {
  return db.prepare(`SELECT * FROM ${SESSIONS_TABLE} ORDER BY id ASC`).all();
}

function expectSessionError(fn, ErrorClass, code, status) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof SessionError, 'error must extend SessionError');
    assert.ok(error instanceof ErrorClass, `error must be a ${ErrorClass.name}`);
    assert.equal(isSessionError(error), true);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return true;
  });
}

function expectAuthzError(fn, ErrorClass, code, status) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof AuthorizationError, 'error must extend AuthorizationError');
    assert.ok(error instanceof ErrorClass, `error must be a ${ErrorClass.name}`);
    assert.equal(isAuthorizationError(error), true);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return true;
  });
}

function makeActor(role, overrides = {}) {
  return { id: 5, role, status: 'active', ...overrides };
}

/* -------------------------------------------------------------------------- */
/* Login                                                                      */
/* -------------------------------------------------------------------------- */

test('login creates a session row, stores only the token digest and updates last_login_at', () => {
  const db = createDb();
  const user = insertUser(db, { email: 'Alice@Cookella.Test' });
  const clock = makeClock();

  const result = login(db, {
    email: '  alice@cookella.test ',
    password: PASSWORD,
    ipAddress: '203.0.113.9',
    userAgent: 'CookellaTest/1.0',
    now: clock.now,
  });

  // Returned identity.
  assert.equal(result.user.id, user.id);
  assert.equal(result.user.email, 'Alice@Cookella.Test');
  assert.equal(result.user.displayName, 'Alice Cook');
  assert.equal(result.user.role, 'user');
  assert.equal(result.user.status, 'active');
  assert.equal(result.user.preferredLanguage, 'en');
  assert.equal('passwordHash' in result.user, false);

  // Returned session.
  assert.equal(isSessionToken(result.session.token), true);
  assert.equal(result.session.userId, user.id);
  assert.equal(result.session.createdAt, START_ISO);
  assert.equal(
    result.session.expiresAt,
    new Date(Date.parse(START_ISO) + DEFAULT_SESSION_TTL_SECONDS * 1000).toISOString(),
  );

  // Exactly one row, digest only.
  const rows = sessionRows(db);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(Number(row.id), result.session.id);
  assert.equal(Number(row.user_id), user.id);
  assert.equal(row.token_hash, sha256(result.session.token));
  assert.notEqual(row.token_hash, result.session.token);
  assert.equal(row.token_hash.length, 64);
  assert.equal(row.ip_address, '203.0.113.9');
  assert.equal(row.user_agent, 'CookellaTest/1.0');
  assert.equal(row.created_at, START_ISO);
  assert.equal(row.expires_at, result.session.expiresAt);
  assert.equal(row.revoked_at, null);

  // The raw token appears in no column of the stored row.
  for (const value of Object.values(row)) {
    assert.notEqual(value, result.session.token);
  }

  // last_login_at is recorded.
  const loginAt = db.prepare('SELECT last_login_at AS v FROM users WHERE id = ?').get(user.id).v;
  assert.equal(loginAt, START_ISO);

  // The token resolves back to the account.
  const auth = validateSession(db, result.session.token, { now: clock.now });
  assert.deepEqual(auth.session, {
    id: result.session.id,
    userId: user.id,
    createdAt: START_ISO,
    expiresAt: result.session.expiresAt,
  });
  assert.equal(auth.user.id, user.id);
  assert.equal(auth.user.email, 'Alice@Cookella.Test');
  assert.equal(auth.user.role, 'user');

  db.close();
});

test('login rejects wrong passwords and unknown accounts with the same typed error and writes nothing', () => {
  const db = createDb();
  const user = insertUser(db);
  const clock = makeClock();

  for (const attempt of [
    { email: user.email, password: 'wrong password' },
    { email: 'nobody@cookella.test', password: PASSWORD },
    { email: user.email, password: '' },
    { email: '', password: PASSWORD },
  ]) {
    assert.throws(
      () => login(db, { ...attempt, now: clock.now }),
      (error) => {
        assert.ok(error instanceof InvalidCredentialsError);
        assert.equal(error.code, 'INVALID_CREDENTIALS');
        assert.equal(error.status, 401);
        assert.equal(error.message.includes(PASSWORD), false);
        assert.equal(error.message.includes('wrong password'), false);
        return true;
      },
    );
  }

  // Case-insensitive e-mail lookup with a wrong password is still generic.
  assert.throws(
    () => login(db, { email: 'ALICE@COOKELLA.TEST', password: 'nope', now: clock.now }),
    InvalidCredentialsError,
  );

  assert.equal(sessionRows(db).length, 0);
  assert.equal(
    db.prepare('SELECT last_login_at AS v FROM users WHERE id = ?').get(user.id).v,
    null,
  );

  db.close();
});

test('login refuses an inactive account after a correct password and creates no session', () => {
  const db = createDb();
  const clock = makeClock();
  const suspended = insertUser(db, {
    email: 'suspended@cookella.test',
    status: 'suspended',
  });
  insertUser(db, { email: 'pending@cookella.test', status: 'pending' });

  for (const email of [suspended.email, 'pending@cookella.test']) {
    expectSessionError(
      () => login(db, { email, password: PASSWORD, now: clock.now }),
      AccountDisabledError,
      'ACCOUNT_DISABLED',
      403,
    );
  }

  assert.equal(sessionRows(db).length, 0);
  assert.equal(
    db.prepare('SELECT last_login_at AS v FROM users WHERE id = ?').get(suspended.id).v,
    null,
  );

  // A wrong password on an inactive account is still reported as bad credentials.
  assert.throws(
    () => login(db, { email: suspended.email, password: 'nope', now: clock.now }),
    InvalidCredentialsError,
  );

  db.close();
});

test('createSession validates the account and accepts explicit TTL, IP and user agent', () => {
  const db = createDb();
  const user = insertUser(db);
  const clock = makeClock();

  const created = createSession(db, {
    userId: user.id,
    ttlSeconds: 90,
    ipAddress: '198.51.100.4',
    userAgent: 'UnitTest/1.0',
    now: clock.now,
  });
  assert.equal(isSessionToken(created.token), true);
  assert.equal(created.expiresAt, new Date(Date.parse(START_ISO) + 90_000).toISOString());

  const row = sessionRows(db)[0];
  assert.equal(row.token_hash, sha256(created.token));
  assert.equal(row.ip_address, '198.51.100.4');
  assert.equal(row.user_agent, 'UnitTest/1.0');

  expectSessionError(
    () => createSession(db, { userId: 999_999, now: clock.now }),
    SessionUserNotFoundError,
    'SESSION_USER_NOT_FOUND',
    404,
  );

  const suspended = insertUser(db, { email: 's@cookella.test', status: 'suspended' });
  expectSessionError(
    () => createSession(db, { userId: suspended.id, now: clock.now }),
    AccountDisabledError,
    'ACCOUNT_DISABLED',
    403,
  );

  // Input validation.
  assert.throws(() => createSession(db, { userId: 0 }), TypeError);
  assert.throws(() => createSession(db, { userId: user.id, ttlSeconds: 0 }), RangeError);
  assert.throws(
    () => createSession(db, { userId: user.id, ttlSeconds: MAX_SESSION_TTL_SECONDS + 1 }),
    RangeError,
  );
  assert.throws(
    () => createSession(db, { userId: user.id, ttlSeconds: 1.5 }),
    TypeError,
  );

  db.close();
});

/* -------------------------------------------------------------------------- */
/* Logout                                                                     */
/* -------------------------------------------------------------------------- */

test('logout invalidates the session and subsequent use of the token fails with SESSION_REVOKED', () => {
  const db = createDb();
  const clock = makeClock();
  const alice = insertUser(db, { email: 'alice@cookella.test' });
  const bob = insertUser(db, { email: 'bob@cookella.test', displayName: 'Bob' });

  const first = login(db, { email: alice.email, password: PASSWORD, now: clock.now });
  const second = login(db, { email: alice.email, password: PASSWORD, now: clock.now });
  const bobLogin = login(db, { email: bob.email, password: PASSWORD, now: clock.now });

  // Both Alice sessions work before logout.
  assert.equal(validateSession(db, first.session.token, { now: clock.now }).user.id, alice.id);
  assert.equal(validateSession(db, second.session.token, { now: clock.now }).user.id, alice.id);

  clock.advanceSeconds(120);
  const result = logout(db, first.session.token, { now: clock.now });
  assert.deepEqual(result, {
    revoked: true,
    sessionId: first.session.id,
    revokedAt: clock.now().toISOString(),
  });

  const row = db
    .prepare(`SELECT * FROM ${SESSIONS_TABLE} WHERE id = ?`)
    .get(first.session.id);
  assert.equal(row.revoked_at, clock.now().toISOString());

  // Reuse fails with a typed revocation error, not merely "not found".
  expectSessionError(
    () => validateSession(db, first.session.token, { now: clock.now }),
    SessionRevokedError,
    'SESSION_REVOKED',
    401,
  );
  assert.throws(
    () => validateSession(db, first.session.token, { now: clock.now }),
    (error) => {
      assert.ok(error instanceof SessionRevokedError);
      assert.equal(error.revokedAt, clock.now().toISOString());
      return true;
    },
  );

  // Revocation is reported even once the session's expiry would have passed.
  clock.advanceSeconds(DEFAULT_SESSION_TTL_SECONDS + 1000);
  expectSessionError(
    () => validateSession(db, first.session.token, { now: clock.now }),
    SessionRevokedError,
    'SESSION_REVOKED',
    401,
  );
  clock.set(START_ISO);
  clock.advanceSeconds(120);

  // Logout is idempotent and does not touch the revocation instant.
  assert.deepEqual(logout(db, first.session.token, { now: clock.now }), {
    revoked: false,
    sessionId: first.session.id,
    revokedAt: new Date(Date.parse(START_ISO) + 120_000).toISOString(),
  });

  // Other sessions (same user and other users) are unaffected.
  assert.equal(validateSession(db, second.session.token, { now: clock.now }).user.id, alice.id);
  assert.equal(validateSession(db, bobLogin.session.token, { now: clock.now }).user.id, bob.id);

  // Unknown or malformed tokens are a quiet no-op that reveals nothing.
  assert.deepEqual(logout(db, 'not-a-session-token', { now: clock.now }), {
    revoked: false,
    sessionId: null,
    revokedAt: null,
  });
  assert.deepEqual(
    logout(db, randomBytes(32).toString('base64url'), { now: clock.now }),
    { revoked: false, sessionId: null, revokedAt: null },
  );
  assert.deepEqual(logout(db, undefined, { now: clock.now }), {
    revoked: false,
    sessionId: null,
    revokedAt: null,
  });
  assert.equal(sessionRows(db).length, 3);

  db.close();
});

test('logoutAllForUser revokes every session of one account and nothing else', () => {
  const db = createDb();
  const clock = makeClock();
  const alice = insertUser(db, { email: 'alice@cookella.test' });
  const bob = insertUser(db, { email: 'bob@cookella.test', displayName: 'Bob' });

  const a1 = login(db, { email: alice.email, password: PASSWORD, now: clock.now });
  const a2 = login(db, { email: alice.email, password: PASSWORD, now: clock.now });
  const a3 = login(db, { email: alice.email, password: PASSWORD, now: clock.now });
  const b1 = login(db, { email: bob.email, password: PASSWORD, now: clock.now });

  // One Alice session is logged out individually first.
  logout(db, a1.session.token, { now: clock.now });

  clock.advanceSeconds(60);
  const result = logoutAllForUser(db, alice.id, { now: clock.now });
  assert.equal(result.revokedCount, 2);
  assert.equal(result.revokedAt, clock.now().toISOString());

  for (const session of [a1, a2, a3]) {
    expectSessionError(
      () => validateSession(db, session.session.token, { now: clock.now }),
      SessionRevokedError,
      'SESSION_REVOKED',
      401,
    );
  }
  assert.equal(validateSession(db, b1.session.token, { now: clock.now }).user.id, bob.id);

  // Second call changes nothing.
  assert.equal(logoutAllForUser(db, alice.id, { now: clock.now }).revokedCount, 0);
  assert.equal(logoutAllForUser(db, bob.id, { now: clock.now }).revokedCount, 1);

  // Logging out everywhere works for accounts without sessions too.
  assert.equal(logoutAllForUser(db, 123_456, { now: clock.now }).revokedCount, 0);

  db.close();
});

test('logout is safe for an expired session and keeps it revoked rather than expired', () => {
  const db = createDb();
  const clock = makeClock();
  const user = insertUser(db);
  const created = createSession(db, { userId: user.id, ttlSeconds: 60, now: clock.now });

  clock.advanceSeconds(120);
  const result = logout(db, created.token, { now: clock.now });
  assert.equal(result.revoked, true);
  assert.equal(result.sessionId, created.id);

  expectSessionError(
    () => validateSession(db, created.token, { now: clock.now }),
    SessionRevokedError,
    'SESSION_REVOKED',
    401,
  );

  db.close();
});

/* -------------------------------------------------------------------------- */
/* Expiry and typed validation failures                                       */
/* -------------------------------------------------------------------------- */

test('expired sessions are rejected with a typed SessionExpiredError at and after expiry', () => {
  const db = createDb();
  const clock = makeClock();
  const user = insertUser(db);
  const created = createSession(db, { userId: user.id, ttlSeconds: 60, now: clock.now });

  // One millisecond before expiry the session is still valid.
  clock.advanceSeconds(59.999);
  const auth = validateSession(db, created.token, { now: clock.now });
  assert.equal(auth.user.id, user.id);

  // At the exact expiry instant it is rejected.
  clock.set(created.expiresAt);
  expectSessionError(
    () => validateSession(db, created.token, { now: clock.now }),
    SessionExpiredError,
    'SESSION_EXPIRED',
    401,
  );
  assert.throws(
    () => validateSession(db, created.token, { now: clock.now }),
    (error) => {
      assert.ok(error instanceof SessionExpiredError);
      assert.equal(error.expiresAt, created.expiresAt);
      return true;
    },
  );

  // And it stays rejected afterwards; validation never revives the row.
  clock.advanceSeconds(3600);
  expectSessionError(
    () => validateSession(db, created.token, { now: clock.now }),
    SessionExpiredError,
    'SESSION_EXPIRED',
    401,
  );

  const row = db.prepare(`SELECT * FROM ${SESSIONS_TABLE} WHERE id = ?`).get(created.id);
  assert.equal(row.revoked_at, null);
  assert.equal(row.expires_at, created.expiresAt);

  // Rotation of an expired session is refused with the same typed error.
  expectSessionError(
    () => rotateSession(db, created.token, { now: clock.now }),
    SessionExpiredError,
    'SESSION_EXPIRED',
    401,
  );

  db.close();
});

test('validateSession distinguishes missing, malformed, unknown, expired and revoked tokens', () => {
  const db = createDb();
  const clock = makeClock();
  const user = insertUser(db);
  const created = createSession(db, { userId: user.id, ttlSeconds: 60, now: clock.now });

  // Missing.
  for (const missing of [undefined, null, '']) {
    expectSessionError(
      () => validateSession(db, missing, { now: clock.now }),
      SessionMissingError,
      'SESSION_MISSING',
      401,
    );
  }

  // Malformed: wrong length, illegal characters, non-strings.
  for (const malformed of [
    'short',
    'x'.repeat(42),
    'x'.repeat(44),
    `${'A'.repeat(42)};`,
    `${'A'.repeat(42)} `,
    'A'.repeat(43) + '; DROP TABLE sessions',
    123,
    {},
  ]) {
    expectSessionError(
      () => validateSession(db, malformed, { now: clock.now }),
      SessionTokenFormatError,
      'SESSION_TOKEN_MALFORMED',
      401,
    );
  }

  // Well-formed but unknown.
  const unknown = randomBytes(32).toString('base64url');
  assert.notEqual(unknown, created.token);
  expectSessionError(
    () => validateSession(db, unknown, { now: clock.now }),
    SessionNotFoundError,
    'SESSION_NOT_FOUND',
    401,
  );

  // A one-character tamper of a real token is simply unknown.
  const tampered = (created.token[0] === 'A' ? 'B' : 'A') + created.token.slice(1);
  expectSessionError(
    () => validateSession(db, tampered, { now: clock.now }),
    SessionNotFoundError,
    'SESSION_NOT_FOUND',
    401,
  );

  // The real token is unaffected by the failed attempts.
  assert.equal(validateSession(db, created.token, { now: clock.now }).user.id, user.id);

  // Deleted account: the session row cascades away and the token is unknown.
  db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
  assert.equal(sessionRows(db).length, 0);
  expectSessionError(
    () => validateSession(db, created.token, { now: clock.now }),
    SessionNotFoundError,
    'SESSION_NOT_FOUND',
    401,
  );

  db.close();
});

test('validateSession refuses a session whose account was suspended after login', () => {
  const db = createDb();
  const clock = makeClock();
  const user = insertUser(db);
  const created = createSession(db, { userId: user.id, now: clock.now });

  db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(user.id);

  expectSessionError(
    () => validateSession(db, created.token, { now: clock.now }),
    AccountDisabledError,
    'ACCOUNT_DISABLED',
    403,
  );

  db.close();
});

/* -------------------------------------------------------------------------- */
/* Rotation                                                                   */
/* -------------------------------------------------------------------------- */

test('rotateSession issues a fresh token, retires the old one and keeps the session row', () => {
  const db = createDb();
  const clock = makeClock();
  const user = insertUser(db);
  const created = createSession(db, {
    userId: user.id,
    ttlSeconds: 60,
    ipAddress: '203.0.113.10',
    userAgent: 'Original/1.0',
    now: clock.now,
  });

  clock.advanceSeconds(30);
  const rotated = rotateSession(db, created.token, {
    ttlSeconds: 3600,
    ipAddress: '203.0.113.20',
    now: clock.now,
  });

  assert.equal(isSessionToken(rotated.token), true);
  assert.notEqual(rotated.token, created.token);
  assert.equal(rotated.session.id, created.id);
  assert.equal(rotated.session.userId, user.id);
  assert.equal(rotated.session.createdAt, created.createdAt);
  assert.equal(
    rotated.session.expiresAt,
    new Date(clock.now().getTime() + 3600 * 1000).toISOString(),
  );

  // No new row; the single row now holds the new digest and expiry.
  const rows = sessionRows(db);
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].id), created.id);
  assert.equal(rows[0].token_hash, sha256(rotated.token));
  assert.notEqual(rows[0].token_hash, sha256(created.token));
  assert.equal(rows[0].expires_at, rotated.session.expiresAt);
  assert.equal(rows[0].created_at, created.createdAt);
  assert.equal(rows[0].ip_address, '203.0.113.20');
  // The omitted user agent is preserved.
  assert.equal(rows[0].user_agent, 'Original/1.0');

  // Old token no longer resolves; new token does.
  expectSessionError(
    () => validateSession(db, created.token, { now: clock.now }),
    SessionNotFoundError,
    'SESSION_NOT_FOUND',
    401,
  );
  const auth = validateSession(db, rotated.token, { now: clock.now });
  assert.equal(auth.user.id, user.id);
  assert.equal(auth.session.id, created.id);
  assert.equal(auth.session.expiresAt, rotated.session.expiresAt);

  // Rotating again with the retired token fails and changes nothing.
  expectSessionError(
    () => rotateSession(db, created.token, { now: clock.now }),
    SessionNotFoundError,
    'SESSION_NOT_FOUND',
    401,
  );
  assert.equal(sessionRows(db)[0].token_hash, sha256(rotated.token));

  // The new token survives until its new expiry, which is beyond the original one.
  clock.set(created.expiresAt);
  clock.advanceSeconds(1);
  assert.equal(validateSession(db, rotated.token, { now: clock.now }).user.id, user.id);

  db.close();
});

test('rotateSession refuses revoked tokens and preserves ownership rules of the session', () => {
  const db = createDb();
  const clock = makeClock();
  const user = insertUser(db);
  const created = createSession(db, { userId: user.id, now: clock.now });

  logout(db, created.token, { now: clock.now });

  expectSessionError(
    () => rotateSession(db, created.token, { now: clock.now }),
    SessionRevokedError,
    'SESSION_REVOKED',
    401,
  );

  // Rotating an unknown/absent token is rejected with the matching typed error.
  expectSessionError(
    () => rotateSession(db, undefined, { now: clock.now }),
    SessionMissingError,
    'SESSION_MISSING',
    401,
  );
  expectSessionError(
    () => rotateSession(db, randomBytes(32).toString('base64url'), { now: clock.now }),
    SessionNotFoundError,
    'SESSION_NOT_FOUND',
    401,
  );

  assert.equal(sessionRows(db).length, 1);
  assert.equal(sessionRows(db)[0].revoked_at, START_ISO);

  db.close();
});

/* -------------------------------------------------------------------------- */
/* Token shape and entropy                                                    */
/* -------------------------------------------------------------------------- */

test('session tokens are 256-bit opaque random values, not derived from user data', () => {
  assert.equal(SESSION_TOKEN_BYTES, 32);
  assert.equal(SESSION_TOKEN_LENGTH, 43);
  assert.deepEqual(SESSION_TOKEN_PATTERN.exec('A'.repeat(43))?.[0], 'A'.repeat(43));

  const db = createDb();
  const clock = makeClock();
  const uniqueMarker = 'Zq7VtR2mXk9Lp4Ws8Nc3Hy6Jd';
  const user = insertUser(db, {
    email: `${uniqueMarker.toLowerCase()}@cookella.test`,
    displayName: `Chef ${uniqueMarker}`,
  });

  const COUNT = 128;
  const tokens = [];
  for (let index = 0; index < COUNT; index += 1) {
    // Same user, identical clock instant: any derivation from user data or
    // time would collide or correlate here.
    tokens.push(createSession(db, { userId: user.id, now: clock.now }).token);
  }

  // Shape: 43 base64url chars decoding to exactly 32 bytes.
  for (const token of tokens) {
    assert.equal(typeof token, 'string');
    assert.equal(token.length, 43);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(isSessionToken(token), true);
    const bytes = Buffer.from(token, 'base64url');
    assert.equal(bytes.length, 32);
    assert.equal(bytes.toString('base64url'), token); // canonical encoding
  }

  // Uniqueness: no collisions across sessions for the same account/instant.
  const unique = new Set(tokens);
  assert.equal(unique.size, COUNT);
  assert.equal(new Set(tokens.map((token) => token.slice(0, 8))).size, COUNT);

  // Entropy sanity: across 128 tokens the full base64url alphabet appears and
  // individual tokens are not patterned or low-entropy.
  const alphabet = new Set(tokens.join(''));
  assert.ok(alphabet.size >= 60, `expected a broad alphabet, saw ${alphabet.size}`);
  for (const token of tokens.slice(0, 10)) {
    const bytes = Buffer.from(token, 'base64url');
    assert.ok(new Set(bytes).size >= 16, 'decoded token should not be low-entropy');
    assert.notEqual(token, token[0].repeat(43));
  }

  // Nothing user-specific appears in any token, and no token is a hash or
  // encoding of user data.
  const forbiddenFragments = [uniqueMarker.toLowerCase()];
  const derivedCandidates = new Set([
    sha256(user.email),
    sha256(user.displayName),
    Buffer.from(user.email).toString('base64url'),
    Buffer.from(String(user.id)).toString('base64url'),
    Buffer.from(sha256(user.email), 'hex').toString('base64url'),
  ]);
  for (const token of tokens) {
    for (const fragment of forbiddenFragments) {
      assert.equal(token.includes(fragment), false);
    }
    assert.equal(derivedCandidates.has(token), false);
    assert.notEqual(token, user.email);
    assert.notEqual(token, sha256(user.email));
    assert.notEqual(token, String(user.id));
  }

  // Storage: one distinct digest per token, never the raw token.
  const rows = sessionRows(db);
  assert.equal(rows.length, COUNT);
  const hashes = new Set(rows.map((row) => row.token_hash));
  assert.equal(hashes.size, COUNT);
  for (let index = 0; index < COUNT; index += 1) {
    assert.equal(rows[index].token_hash, sha256(tokens[index]));
    assert.notEqual(rows[index].token_hash, tokens[index]);
  }
  // The raw token is never persisted in any column.
  for (const row of rows) {
    for (const value of Object.values(row)) {
      if (typeof value === 'string') {
        assert.equal(tokens.includes(value), false);
      }
    }
  }

  // assertSessionToken accepts issued tokens and rejects everything else.
  assert.equal(assertSessionToken(tokens[0]), undefined);
  for (const bad of [undefined, null, '', 'x'.repeat(42), `${'A'.repeat(42)};`, `${'A'.repeat(43)}!`, 7]) {
    assert.throws(() => assertSessionToken(bad), SessionTokenFormatError);
  }

  db.close();
});

test('each login receives an unrelated token even for the same account at the same instant', () => {
  const db = createDb();
  const clock = makeClock();
  const user = insertUser(db);

  const a = login(db, { email: user.email, password: PASSWORD, now: clock.now });
  const b = login(db, { email: user.email, password: PASSWORD, now: clock.now });

  assert.notEqual(a.session.token, b.session.token);
  assert.notEqual(a.session.id, b.session.id);
  assert.equal(sessionRows(db).length, 2);
  assert.equal(validateSession(db, a.session.token, { now: clock.now }).session.id, a.session.id);
  assert.equal(validateSession(db, b.session.token, { now: clock.now }).session.id, b.session.id);

  db.close();
});

/* -------------------------------------------------------------------------- */
/* Role guards                                                                */
/* -------------------------------------------------------------------------- */

test('role guards allow and deny representative actions for every admin role', () => {
  // One row per role with the actions that role may and may not perform,
  // taken from the least-privilege matrix in domain/admin/permissions.ts.
  const ROLE_CASES = [
    {
      role: 'super_admin',
      allowed: ['config.read', 'config.write', 'homepage.write', 'seo.write', 'workflow.write', 'audit.read'],
      denied: [],
    },
    {
      role: 'content_admin',
      allowed: ['config.read', 'config.write', 'homepage.write', 'seo.write', 'workflow.write', 'audit.read'],
      denied: [],
    },
    {
      role: 'editor',
      allowed: ['homepage.read', 'homepage.write', 'seo.write', 'workflow.write'],
      denied: ['config.write', 'audit.read'],
    },
    {
      role: 'moderator',
      allowed: ['homepage.read', 'workflow.read', 'workflow.write'],
      denied: ['homepage.write', 'seo.write', 'config.write', 'audit.read'],
    },
    {
      role: 'translator',
      allowed: ['seo.read', 'seo.write', 'workflow.read'],
      denied: ['homepage.write', 'workflow.write', 'config.write', 'audit.read'],
    },
    {
      role: 'support',
      allowed: ['homepage.read', 'seo.read'],
      denied: ['homepage.write', 'seo.write', 'workflow.write', 'config.write', 'audit.read'],
    },
    {
      role: 'creator_manager',
      allowed: ['homepage.read'],
      denied: ['homepage.write', 'seo.write', 'workflow.write', 'config.write', 'audit.read'],
    },
    { role: 'creator', allowed: [], denied: ['homepage.read', 'homepage.write', 'seo.write', 'config.write'] },
    { role: 'user', allowed: [], denied: ['homepage.read', 'homepage.write', 'seo.write', 'config.write'] },
  ];

  assert.deepEqual(
    ROLE_CASES.map((entry) => entry.role).sort(),
    [...ADMIN_ROLES].sort(),
    'every schema role must be covered',
  );

  for (const { role, allowed, denied } of ROLE_CASES) {
    const actor = makeActor(role);

    // allow
    for (const permission of allowed) {
      assert.equal(hasPermission(actor, permission), true, `${role} should have ${permission}`);
      assert.equal(requirePermission(actor, permission), actor, `${role} should be allowed ${permission}`);
      assert.equal(
        ROLE_PERMISSIONS[role].includes(permission),
        true,
        `${role} case disagrees with the permission matrix for ${permission}`,
      );
    }

    // deny
    for (const permission of denied) {
      assert.equal(hasPermission(actor, permission), false, `${role} must not have ${permission}`);
      expectAuthzError(
        () => requirePermission(actor, permission),
        ForbiddenError,
        'FORBIDDEN',
        403,
      );
      assert.equal(hasAdminPermission(role, permission), false);
    }

    // Every declared permission agrees with the shared matrix.
    for (const permission of ROLE_PERMISSIONS[role]) {
      assert.equal(hasPermission(actor, permission), true);
      assert.equal(requirePermission(actor, permission), actor);
    }

    // Admin console entry: every admin role may enter, plain users/creators may not.
    if (role === 'user' || role === 'creator') {
      assert.equal(ADMIN_CONSOLE_ROLES.includes(role), false);
      expectAuthzError(() => requireAdmin(actor), ForbiddenError, 'FORBIDDEN', 403);
    } else {
      assert.equal(ADMIN_CONSOLE_ROLES.includes(role), true);
      assert.equal(requireAdmin(actor), actor);
    }

    // Unknown permission strings are always denied.
    assert.equal(hasPermission(actor, 'config.destroy'), false);
    expectAuthzError(
      () => requirePermission(actor, 'config.destroy'),
      ForbiddenError,
      'FORBIDDEN',
      403,
    );
  }

  // Specific representative actions named by the product.
  const editor = makeActor('editor');
  assert.equal(requirePermission(editor, 'seo.write'), editor);
  assert.equal(requirePermission(editor, 'workflow.write'), editor);
  expectAuthzError(() => requirePermission(editor, 'config.write'), ForbiddenError, 'FORBIDDEN', 403);

  const moderator = makeActor('moderator');
  assert.equal(requirePermission(moderator, 'workflow.write'), moderator);
  expectAuthzError(() => requirePermission(moderator, 'homepage.write'), ForbiddenError, 'FORBIDDEN', 403);

  const translator = makeActor('translator');
  assert.equal(requirePermission(translator, 'seo.write'), translator);
  expectAuthzError(() => requirePermission(translator, 'workflow.write'), ForbiddenError, 'FORBIDDEN', 403);

  const support = makeActor('support');
  assert.equal(requirePermission(support, 'homepage.read'), support);
  expectAuthzError(() => requirePermission(support, 'seo.write'), ForbiddenError, 'FORBIDDEN', 403);

  const manager = makeActor('creator_manager');
  assert.equal(requirePermission(manager, 'homepage.read'), manager);
  expectAuthzError(() => requirePermission(manager, 'homepage.write'), ForbiddenError, 'FORBIDDEN', 403);
});

test('requireRole and requireAdmin enforce exact role membership and reject unknown roles', () => {
  const editor = makeActor('editor');
  const moderator = makeActor('moderator');
  const translator = makeActor('translator');

  assert.equal(requireRole(editor, 'editor'), editor);
  assert.equal(requireRole(editor, ['moderator', 'editor']), editor);
  assert.equal(requireRole(moderator, ['moderator', 'editor']), moderator);
  expectAuthzError(() => requireRole(translator, ['moderator', 'editor']), ForbiddenError, 'FORBIDDEN', 403);
  expectAuthzError(() => requireRole(translator, 'editor'), ForbiddenError, 'FORBIDDEN', 403);

  // An empty role list always denies, even for a super admin.
  expectAuthzError(
    () => requireRole(makeActor('super_admin'), []),
    ForbiddenError,
    'FORBIDDEN',
    403,
  );

  // Role names are exact; casing or whitespace cannot smuggle access.
  for (const role of ['Editor', 'editor ', ' editor', 'superadmin', 'root', 'SUPER_ADMIN']) {
    const forged = makeActor(role);
    expectAuthzError(() => requireAdmin(forged), ForbiddenError, 'FORBIDDEN', 403);
    expectAuthzError(() => requireRole(forged, 'editor'), ForbiddenError, 'FORBIDDEN', 403);
    expectAuthzError(() => requirePermission(forged, 'config.write'), ForbiddenError, 'FORBIDDEN', 403);
    assert.equal(hasPermission(forged, 'config.write'), false);
  }

  // A non-admin actor cannot pass requireAdmin even with a wildcard-looking id.
  expectAuthzError(
    () => requireAdmin({ id: 1, role: 'user', status: 'active' }),
    ForbiddenError,
    'FORBIDDEN',
    403,
  );

  // `requireUser` accepts any active actor (the guards do not invent roles).
  const user = makeActor('user');
  assert.equal(requireUser(user), user);
  assert.equal(requireRole(user, 'user'), user);

  // Session users produced by validateSession plug straight into the guards.
  const db = createDb();
  const clock = makeClock();
  const admin = insertUser(db, {
    email: 'admin@cookella.test',
    displayName: 'Admin',
    role: 'content_admin',
  });
  const session = createSession(db, { userId: admin.id, now: clock.now });
  const auth = validateSession(db, session.token, { now: clock.now });
  assert.equal(requireAdmin(auth.user), auth.user);
  assert.equal(requirePermission(auth.user, 'config.write'), auth.user);
  expectAuthzError(
    () => requirePermission(auth.user, 'unknown.permission'),
    ForbiddenError,
    'FORBIDDEN',
    403,
  );
  db.close();
});

test('role guards reject unauthenticated and inactive actors with typed 401/403 errors', () => {
  const badActors = [
    null,
    undefined,
    {},
    'super_admin',
    42,
    { role: 'super_admin', status: 'active' }, // no id
    { id: 0, role: 'super_admin', status: 'active' },
    { id: -1, role: 'super_admin', status: 'active' },
    { id: 1.5, role: 'super_admin', status: 'active' },
    { id: '1', role: 'super_admin', status: 'active' },
    { id: 1, role: '', status: 'active' },
    { id: 1, role: 123, status: 'active' },
    { id: 1, role: 'super_admin', status: 5 },
  ];

  for (const actor of badActors) {
    assert.equal(isActorLike(actor), false);
    expectAuthzError(() => requireUser(actor), UnauthenticatedError, 'UNAUTHENTICATED', 401);
    expectAuthzError(() => requireRole(actor, 'super_admin'), UnauthenticatedError, 'UNAUTHENTICATED', 401);
    expectAuthzError(() => requireAdmin(actor), UnauthenticatedError, 'UNAUTHENTICATED', 401);
    expectAuthzError(() => requirePermission(actor, 'config.write'), UnauthenticatedError, 'UNAUTHENTICATED', 401);
    assert.equal(hasPermission(actor, 'config.write'), false);
  }

  // Authenticated but not active: forbidden, even for the highest role.
  for (const status of ['suspended', 'deleted', 'pending']) {
    const inactive = { id: 1, role: 'super_admin', status };
    assert.equal(isActorLike(inactive), true);
    expectAuthzError(() => requireUser(inactive), ForbiddenError, 'FORBIDDEN', 403);
    expectAuthzError(() => requireRole(inactive, 'super_admin'), ForbiddenError, 'FORBIDDEN', 403);
    expectAuthzError(() => requireAdmin(inactive), ForbiddenError, 'FORBIDDEN', 403);
    expectAuthzError(() => requirePermission(inactive, 'config.write'), ForbiddenError, 'FORBIDDEN', 403);
    assert.equal(hasPermission(inactive, 'config.write'), false);
  }

  // A minimal actor without status is treated as active.
  assert.equal(requireAdmin({ id: 3, role: 'support' }).role, 'support');
  assert.equal(isActorLike({ id: 3, role: 'support' }), true);
});

/* -------------------------------------------------------------------------- */
/* Ownership guards                                                           */
/* -------------------------------------------------------------------------- */

test('ownership guards deny access to another user\'s private resources', () => {
  const owner = makeActor('user', { id: 7 });
  const other = makeActor('user', { id: 8 });
  const admin = makeActor('super_admin', { id: 1 });

  const privateNote = { id: 42, userId: 7, body: 'my private note', isPrivate: true };
  const privateCollection = { id: 9, userId: 7, name: 'Family recipes' };
  const privateList = { id: 3, userId: 7, title: 'Weekend shopping' };
  const draftSubmission = { id: 4, userId: 7, status: 'draft' };
  const aiJob = { id: 5, userId: 7, type: 'recipe_generation' };

  // The owner keeps access to each of their resources.
  for (const resource of [privateNote, privateCollection, privateList, draftSubmission, aiJob]) {
    assert.equal(requireOwnership(owner, resource), resource);
    assert.equal(canAccessOwnedResource(owner, resource), true);
  }

  // Any other account is denied with OWNERSHIP_DENIED (403).
  for (const resource of [privateNote, privateCollection, privateList, draftSubmission, aiJob]) {
    expectAuthzError(
      () => requireOwnership(other, resource),
      OwnershipError,
      'OWNERSHIP_DENIED',
      403,
    );
    assert.equal(canAccessOwnedResource(other, resource), false);
    assert.throws(
      () => requireOwnership(other, resource),
      (error) => {
        // The denial must not disclose the owner's id.
        assert.equal(/owner|user\s*7|\b7\b/i.test(error.message), false);
        return true;
      },
    );
  }

  // There is no implicit admin override for private resources.
  expectAuthzError(
    () => requireOwnership(admin, privateNote),
    OwnershipError,
    'OWNERSHIP_DENIED',
    403,
  );
  assert.equal(canAccessOwnedResource(admin, privateNote), false);

  // Owner ids stored as strings (SQLite may surface either) still match.
  const stringOwned = { id: 11, userId: '7' };
  assert.equal(requireOwnership(owner, stringOwned), stringOwned);
  assert.equal(requireOwnership({ id: 7, role: 'user', status: 'active' }, stringOwned), stringOwned);
  expectAuthzError(() => requireOwnership(other, stringOwned), OwnershipError, 'OWNERSHIP_DENIED', 403);

  // `ownerId` is accepted as a legacy alias for `userId`.
  const legacyOwned = { id: 12, ownerId: 7 };
  assert.equal(requireOwnership(owner, legacyOwned), legacyOwned);
  expectAuthzError(() => requireOwnership(other, legacyOwned), OwnershipError, 'OWNERSHIP_DENIED', 403);

  // Fail closed: a resource with no owner is denied to everybody.
  for (const ownerless of [{}, { userId: null }, { ownerId: '' }, { userId: 0 }, { userId: -3 }, { userId: 7.5 }]) {
    expectAuthzError(() => requireOwnership(owner, ownerless), OwnershipError, 'OWNERSHIP_DENIED', 403);
    assert.equal(canAccessOwnedResource(owner, ownerless), false);
  }
  for (const malformed of [null, undefined, 'note', 42, []]) {
    expectAuthzError(() => requireOwnership(owner, malformed), OwnershipError, 'OWNERSHIP_DENIED', 403);
  }

  // sameUserIdentity normalizes numeric/string spellings only.
  assert.equal(sameUserIdentity(7, '7'), true);
  assert.equal(sameUserIdentity('7', 7), true);
  assert.equal(sameUserIdentity(7, 8), false);
  assert.equal(sameUserIdentity(7, ' 7 '), true);
  assert.equal(sameUserIdentity(0, 0), false);
  assert.equal(sameUserIdentity(null, null), false);
  assert.equal(sameUserIdentity('abc', 'abc'), true);
  assert.equal(sameUserIdentity('abc', 'ABC'), false);

  {
    // Resources loaded from the real schema behave the same way.
    const db = createDb();
    const clock = makeClock();
    const alice = insertUser(db, { email: 'alice@cookella.test' });
    const bob = insertUser(db, { email: 'bob@cookella.test', displayName: 'Bob' });
    const result = db
      .prepare('INSERT INTO notes (user_id, title, body, is_private) VALUES (?, ?, ?, 1)')
      .run(alice.id, 'Private', 'only for Alice');
    const noteRow = db
      .prepare('SELECT id, user_id AS userId, title, body FROM notes WHERE id = ?')
      .get(Number(result.lastInsertRowid));
    const aliceActor = { id: alice.id, role: 'user', status: 'active' };
    const bobActor = { id: bob.id, role: 'user', status: 'active' };
    assert.equal(requireOwnership(aliceActor, noteRow), noteRow);
    expectAuthzError(() => requireOwnership(bobActor, noteRow), OwnershipError, 'OWNERSHIP_DENIED', 403);
    db.close();
  }
});

test('ownership guards honour an explicit public opt-in only for public/shared resources', () => {
  const owner = makeActor('user', { id: 7 });
  const other = makeActor('user', { id: 8 });

  const publicCollection = { userId: 7, visibility: 'public' };
  const sharedCollection = { userId: 7, visibility: 'shared' };
  const flaggedPublic = { userId: 7, isPublic: true };
  const flaggedPublicInt = { userId: 7, is_public: 1 };

  // Without the opt-in, even public resources are treated as private.
  expectAuthzError(
    () => requireOwnership(other, publicCollection),
    OwnershipError,
    'OWNERSHIP_DENIED',
    403,
  );
  assert.equal(canAccessOwnedResource(other, publicCollection), false);

  // With { allowPublic: true } public/shared resources open up...
  for (const resource of [publicCollection, sharedCollection, flaggedPublic, flaggedPublicInt]) {
    assert.equal(requireOwnership(other, resource, { allowPublic: true }), resource);
    assert.equal(canAccessOwnedResource(other, resource, { allowPublic: true }), true);
    // ...while the owner always keeps access.
    assert.equal(requireOwnership(owner, resource), resource);
  }

  // ...but private ones never do.
  for (const resource of [
    { userId: 7, visibility: 'private' },
    { userId: 7, isPublic: false },
    { userId: 7, is_public: 0 },
    { userId: 7 },
  ]) {
    expectAuthzError(
      () => requireOwnership(other, resource, { allowPublic: true }),
      OwnershipError,
      'OWNERSHIP_DENIED',
      403,
    );
    assert.equal(canAccessOwnedResource(other, resource, { allowPublic: true }), false);
  }

  // Options are validated.
  assert.throws(() => requireOwnership(other, publicCollection, { allowPublic: 'yes' }), TypeError);
  assert.throws(() => requireOwnership(other, publicCollection, null), TypeError);

  // Owner-only check by raw id.
  assert.equal(requireOwnershipOf(owner, 7), owner);
  assert.equal(requireOwnershipOf(owner, '7'), owner);
  expectAuthzError(() => requireOwnershipOf(other, 7), OwnershipError, 'OWNERSHIP_DENIED', 403);
  for (const badOwner of [null, undefined, '', 0, -1, 7.5, '  ']) {
    expectAuthzError(() => requireOwnershipOf(owner, badOwner), OwnershipError, 'OWNERSHIP_DENIED', 403);
  }
});

test('ownership guards require an authenticated active actor', () => {
  const resource = { userId: 7, isPublic: true };

  for (const actor of [null, undefined, {}, { id: 0, role: 'user' }, { id: 7, role: '' }, 'user']) {
    expectAuthzError(() => requireOwnership(actor, resource), UnauthenticatedError, 'UNAUTHENTICATED', 401);
    expectAuthzError(
      () => requireOwnership(actor, resource, { allowPublic: true }),
      UnauthenticatedError,
      'UNAUTHENTICATED',
      401,
    );
    expectAuthzError(() => requireOwnershipOf(actor, 7), UnauthenticatedError, 'UNAUTHENTICATED', 401);
    assert.equal(canAccessOwnedResource(actor, resource, { allowPublic: true }), false);
  }

  for (const actor of [
    { id: 7, role: 'user', status: 'suspended' },
    { id: 7, role: 'super_admin', status: 'deleted' },
  ]) {
    expectAuthzError(() => requireOwnership(actor, { userId: 7 }), ForbiddenError, 'FORBIDDEN', 403);
    expectAuthzError(() => requireOwnershipOf(actor, 7), ForbiddenError, 'FORBIDDEN', 403);
    assert.equal(canAccessOwnedResource(actor, { userId: 7 }), false);
  }
});

/* -------------------------------------------------------------------------- */
/* Cookie plumbing                                                            */
/* -------------------------------------------------------------------------- */

test('buildSessionCookie emits a hardened httpOnly cookie with configurable attributes', () => {
  const db = createDb();
  const clock = makeClock();
  const user = insertUser(db);
  const created = createSession(db, { userId: user.id, now: clock.now });
  const token = created.token;

  const header = buildSessionCookie(token, { now: clock.now });
  const expectedExpires = new Date(
    Date.parse(START_ISO) + DEFAULT_SESSION_TTL_SECONDS * 1000,
  ).toUTCString();

  assert.equal(
    header,
    `${SESSION_COOKIE_NAME}=${token}; Max-Age=${DEFAULT_SESSION_TTL_SECONDS}; Path=/; ` +
      `Expires=${expectedExpires}; HttpOnly; SameSite=Lax; Secure`,
  );
  assert.equal(header.includes('HttpOnly'), true);
  assert.equal(header.includes('Secure'), true);
  assert.equal(header.includes('SameSite=Lax'), true);
  assert.equal(header.startsWith(`${SESSION_COOKIE_NAME}=${token};`), true);
  assert.equal(header.includes('Domain='), false);

  // The first name=value pair round-trips through the cookie reader.
  const pair = header.split(';')[0];
  assert.equal(readSessionCookie(pair), token);

  // Custom attributes.
  const custom = buildSessionCookie(token, {
    maxAgeSeconds: 3600,
    path: '/fa',
    domain: 'cookella.example',
    secure: false,
    sameSite: 'Strict',
    httpOnly: false,
    now: clock.now,
  });
  assert.equal(
    custom,
    `${SESSION_COOKIE_NAME}=${token}; Max-Age=3600; Path=/fa; Domain=cookella.example; ` +
      `Expires=${new Date(Date.parse(START_ISO) + 3_600_000).toUTCString()}; SameSite=Strict`,
  );
  assert.equal(custom.includes('HttpOnly'), false);
  assert.equal(custom.includes('Secure'), false);

  // Token shape is enforced before anything is reflected into a header.
  for (const bad of [
    '',
    'short',
    `${token}; HttpOnly`,
    `${token}\r\nX-Injected: 1`,
    'A'.repeat(42),
    null,
    undefined,
    123,
  ]) {
    assert.throws(() => buildSessionCookie(bad), SessionTokenFormatError);
  }
  assert.throws(
    () => buildSessionCookie(token, { maxAgeSeconds: 0, now: clock.now }),
    RangeError,
  );
  assert.throws(
    () => buildSessionCookie(token, { maxAgeSeconds: -5, now: clock.now }),
    RangeError,
  );
  assert.throws(
    () => buildSessionCookie(token, { maxAgeSeconds: Number.MAX_SAFE_INTEGER, now: clock.now }),
    RangeError,
  );
  assert.throws(
    () => buildSessionCookie(token, { path: 'no-leading-slash', now: clock.now }),
    RangeError,
  );
  assert.throws(
    () => buildSessionCookie(token, { domain: 'evil.example; Path=/', now: clock.now }),
    RangeError,
  );
  assert.throws(
    () => buildSessionCookie(token, { sameSite: 'Sometimes', now: clock.now }),
    RangeError,
  );

  db.close();
});

test('buildClearSessionCookie expires the cookie immediately with matching attributes', () => {
  assert.equal(
    buildClearSessionCookie(),
    `${SESSION_COOKIE_NAME}=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; ` +
      'HttpOnly; SameSite=Lax; Secure',
  );

  const custom = buildClearSessionCookie({
    path: '/en',
    domain: 'cookella.example',
    secure: false,
    sameSite: 'Strict',
  });
  assert.equal(
    custom,
    `${SESSION_COOKIE_NAME}=; Max-Age=0; Path=/en; Domain=cookella.example; ` +
      'Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict',
  );
  assert.equal(custom.includes('; Secure'), false);

  // Clearing the cookie makes the browser send nothing, so the reader sees none.
  assert.equal(readSessionCookie(custom.split(';')[0]), null);
});

test('readSessionCookie parses Cookie headers defensively', () => {
  const token = randomBytes(32).toString('base64url');

  assert.equal(readSessionCookie(`${SESSION_COOKIE_NAME}=${token}`), token);
  assert.equal(readSessionCookie(`theme=dark; ${SESSION_COOKIE_NAME}=${token}; lang=fa`), token);
  assert.equal(readSessionCookie(`  ${SESSION_COOKIE_NAME} = ${token}  `), token);
  assert.equal(readSessionCookie(`cookella_session_other=x; ${SESSION_COOKIE_NAME}=${token}`), token);

  // Absent, empty or unrelated cookies yield null.
  for (const header of [
    undefined,
    null,
    '',
    '   ',
    'theme=dark',
    'cookella_session_other=abc',
    `${SESSION_COOKIE_NAME}=`,
    `${SESSION_COOKIE_NAME}=; theme=dark`,
    'cookella_session',
    123,
    {},
  ]) {
    assert.equal(readSessionCookie(header), null);
  }

  // Percent-decoding succeeds for valid escapes and fails closed otherwise.
  assert.equal(readSessionCookie(`${SESSION_COOKIE_NAME}=hello%20world`), 'hello world');
  assert.equal(readSessionCookie(`${SESSION_COOKIE_NAME}=%E0%A4%A`), null);
});

test('readSessionTokenFromRequest extracts the session cookie from Headers, records and Maps', () => {
  const token = randomBytes(32).toString('base64url');
  const cookie = `theme=dark; ${SESSION_COOKIE_NAME}=${token}`;

  assert.equal(readSessionTokenFromRequest(new Request('http://localhost/', { headers: { cookie } })), token);
  assert.equal(readSessionTokenFromRequest({ headers: new Headers({ cookie }) }), token);
  assert.equal(readSessionTokenFromRequest({ headers: { cookie } }), token);
  assert.equal(readSessionTokenFromRequest({ headers: { Cookie: cookie } }), token);
  assert.equal(readSessionTokenFromRequest({ headers: new Map([['cookie', cookie]]) }), token);

  for (const request of [
    null,
    undefined,
    {},
    { headers: null },
    { headers: {} },
    { headers: { cookie: '' } },
    { headers: new Headers() },
    'cookie=...',
  ]) {
    assert.equal(readSessionTokenFromRequest(request), null);
  }
});

test('cookie and request helpers resolve the same session as validateSession', () => {
  const db = createDb();
  const clock = makeClock();
  const user = insertUser(db, { email: 'cookie@cookella.test', displayName: 'Cookie User' });
  const created = createSession(db, { userId: user.id, ttlSeconds: 120, now: clock.now });
  const cookieHeader = `${SESSION_COOKIE_NAME}=${created.token}`;

  assert.equal(validateSessionFromCookieHeader(db, cookieHeader, { now: clock.now }).user.id, user.id);
  assert.equal(getSessionFromCookieHeader(db, cookieHeader, { now: clock.now }).user.id, user.id);
  assert.equal(
    validateSessionFromRequest(db, { headers: new Headers({ cookie: cookieHeader }) }, { now: clock.now }).user.id,
    user.id,
  );
  assert.equal(
    getSessionFromRequest(db, { headers: { cookie: cookieHeader } }, { now: clock.now }).user.id,
    user.id,
  );

  // Missing cookie: strict helper throws, lenient helper returns null.
  expectSessionError(
    () => validateSessionFromCookieHeader(db, 'theme=dark', { now: clock.now }),
    SessionMissingError,
    'SESSION_MISSING',
    401,
  );
  assert.equal(getSessionFromCookieHeader(db, 'theme=dark', { now: clock.now }), null);
  expectSessionError(
    () => validateSessionFromRequest(db, { headers: {} }, { now: clock.now }),
    SessionMissingError,
    'SESSION_MISSING',
    401,
  );
  assert.equal(getSessionFromRequest(db, { headers: {} }, { now: clock.now }), null);

  // Expired: typed error for the strict helper, null for the lenient one.
  clock.advanceSeconds(121);
  expectSessionError(
    () => validateSessionFromCookieHeader(db, cookieHeader, { now: clock.now }),
    SessionExpiredError,
    'SESSION_EXPIRED',
    401,
  );
  assert.equal(getSessionFromCookieHeader(db, cookieHeader, { now: clock.now }), null);
  assert.equal(
    getSessionFromRequest(db, { headers: { cookie: cookieHeader } }, { now: clock.now }),
    null,
  );

  // Malformed cookie value fails validation rather than crashing the lenient helper.
  clock.set(START_ISO);
  assert.equal(getSessionFromCookieHeader(db, `${SESSION_COOKIE_NAME}=not-a-token`, { now: clock.now }), null);
  expectSessionError(
    () => validateSessionFromCookieHeader(db, `${SESSION_COOKIE_NAME}=not-a-token`, { now: clock.now }),
    SessionTokenFormatError,
    'SESSION_TOKEN_MALFORMED',
    401,
  );

  // After logout both helpers stop recognising the cookie.
  logout(db, created.token, { now: clock.now });
  expectSessionError(
    () => validateSessionFromCookieHeader(db, cookieHeader, { now: clock.now }),
    SessionRevokedError,
    'SESSION_REVOKED',
    401,
  );
  assert.equal(getSessionFromCookieHeader(db, cookieHeader, { now: clock.now }), null);
  assert.equal(
    getSessionFromRequest(db, { headers: new Headers({ cookie: cookieHeader }) }, { now: clock.now }),
    null,
  );

  db.close();
});

test('serializeCookie validates names, values and attributes to prevent header injection', () => {
  const token = randomBytes(32).toString('base64url');

  assert.equal(
    serializeCookie('a', 'b', { now: () => new Date(0) }),
    'a=b; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax; Secure',
  );

  for (const badName of ['', 'a b', 'a=b', 'a;b', 'a\r\nb', 'a,b', null, 5]) {
    assert.throws(() => serializeCookie(badName, 'value'), RangeError);
  }
  for (const badValue of ['a;b', 'a b', 'a,b', 'a"b', 'a\\b', 'a\r\nb']) {
    assert.throws(() => serializeCookie('a', badValue), RangeError);
  }
  for (const badValue of [5, null, undefined]) {
    assert.throws(() => serializeCookie('a', badValue), TypeError);
  }
  assert.throws(() => serializeCookie('a', 'x'.repeat(5000)), RangeError);
  assert.throws(() => serializeCookie('a', 'b', { maxAgeSeconds: -1 }), RangeError);
  assert.throws(() => serializeCookie('a', 'b', { maxAgeSeconds: 1.5 }), RangeError);
  assert.throws(() => serializeCookie('a', 'b', { path: '/x; y' }), RangeError);
  assert.throws(() => serializeCookie('a', 'b', { domain: 'bad domain' }), RangeError);
  assert.throws(() => serializeCookie('a', 'b', { sameSite: 'Invalid' }), RangeError);
  assert.throws(() => serializeCookie('a', 'b', { secure: 'yes' }), TypeError);
  assert.throws(() => serializeCookie('a', 'b', { httpOnly: 1 }), TypeError);

  // The token value is always safe and serializes unchanged.
  assert.equal(serializeCookie('s', token).startsWith(`s=${token};`), true);
});

/* -------------------------------------------------------------------------- */
/* Schema helpers                                                             */
/* -------------------------------------------------------------------------- */

test('ensureSessionSchema is idempotent and leaves existing rows untouched', () => {
  const db = createDb();
  const clock = makeClock();
  const user = insertUser(db);
  const created = createSession(db, { userId: user.id, now: clock.now });

  // Re-running the helper against the migrated schema is a no-op.
  ensureSessionSchema(db);
  ensureSessionSchema(db);
  assert.equal(sessionRows(db).length, 1);
  assert.equal(validateSession(db, created.token, { now: clock.now }).user.id, user.id);

  // A fresh database with only the sessions table helper still works once
  // migration-created tables are present (covered above); a non-database
  // handle is rejected.
  assert.throws(() => ensureSessionSchema(null), TypeError);
  assert.throws(() => ensureSessionSchema({}), TypeError);

  db.close();
});
