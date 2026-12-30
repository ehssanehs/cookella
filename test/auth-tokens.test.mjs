import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { hashPasswordSync } from '../src/server/domain/auth/passwords.ts';
import {
  AUTH_SESSIONS_TABLE,
  AUTH_TOKENS_TABLE,
  AuthTokenError,
  DEFAULT_SESSION_TTL_SECONDS,
  DEFAULT_TOKEN_TTL_SECONDS,
  LOCAL_OUTBOX_TABLE,
  MAX_TOKEN_LENGTH,
  OUTBOX_STATUS_PENDING,
  PASSWORD_RESET_SESSION_REASON,
  TOKEN_BYTES,
  TOKEN_PURPOSE,
  TOKEN_PURPOSES,
  TokenAlreadyUsedError,
  TokenExpiredError,
  TokenNotFoundError,
  TokenPurposeMismatchError,
  completePasswordReset,
  consumeToken,
  consumeVerificationToken,
  createSession,
  ensureAuthTokenSchema,
  getOutboxMessageForToken,
  getSessionById,
  invalidateSessionsForUser,
  isAuthTokenError,
  isSessionActive,
  issuePasswordRecoveryToken,
  issueToken,
  issueVerificationToken,
  listOutboxMessages,
  listSessionsForUser,
  verifySession,
} from '../src/server/domain/auth/tokens.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const FAST_HASH = { N: 1024, r: 8, p: 1 };

function openDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

function countRows(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
}

function tokenRows(db) {
  return db.prepare(`SELECT * FROM ${AUTH_TOKENS_TABLE} ORDER BY rowid ASC`).all();
}

function outboxRows(db) {
  return db.prepare(`SELECT * FROM ${LOCAL_OUTBOX_TABLE} ORDER BY rowid ASC`).all();
}

function sessionRows(db) {
  return db.prepare(`SELECT * FROM ${AUTH_SESSIONS_TABLE} ORDER BY rowid ASC`).all();
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeClock(iso = '2026-03-01T10:00:00.000Z') {
  let current = new Date(iso);
  return {
    now: () => new Date(current.getTime()),
    advance(ms) {
      current = new Date(current.getTime() + ms);
    },
    set(isoValue) {
      current = new Date(isoValue);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Issuance and local outbox                                                  */
/* -------------------------------------------------------------------------- */

test('issuing a recovery token stores only its hash and writes exactly one outbox record', () => {
  const db = openDb();
  const clock = makeClock();
  const issued = issuePasswordRecoveryToken(db, {
    userId: 'user-1',
    recipient: 'sara@example.com',
    now: clock.now,
  });

  assert.equal(issued.purpose, TOKEN_PURPOSE.PASSWORD_RECOVERY);
  assert.equal(issued.userId, 'user-1');
  assert.equal(issued.recipient, 'sara@example.com');
  assert.equal(typeof issued.token, 'string');
  assert.equal(Buffer.from(issued.token, 'base64url').length, TOKEN_BYTES);
  assert.equal(issued.tokenHash, sha256(issued.token));
  assert.equal(issued.createdAt, '2026-03-01T10:00:00.000Z');
  // Default recovery lifetime is one hour.
  assert.equal(issued.expiresAt, '2026-03-01T11:00:00.000Z');
  assert.equal(DEFAULT_TOKEN_TTL_SECONDS.password_recovery, 3600);

  // Token table: exactly one row, hash only, never the raw token.
  const tokens = tokenRows(db);
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].token_hash, issued.tokenHash);
  assert.notEqual(tokens[0].token_hash, issued.token);
  assert.equal(JSON.stringify(tokens[0]).includes(issued.token), false);
  assert.equal(tokens[0].consumed_at, null);

  // Outbox: exactly one record containing recipient, type and expiry.
  const outbox = listOutboxMessages(db);
  assert.equal(outbox.length, 1);
  assert.equal(outboxRows(db).length, 1);
  const message = outbox[0];
  assert.equal(message.tokenId, issued.id);
  assert.equal(message.recipient, 'sara@example.com');
  assert.equal(message.type, 'password_recovery');
  assert.equal(message.expiresAt, issued.expiresAt);
  assert.equal(message.createdAt, issued.createdAt);
  assert.equal(message.status, OUTBOX_STATUS_PENDING);
  assert.equal(message.deliveredAt, null);
  assert.equal(issued.outbox.id, message.id);
  assert.equal(message.body.includes(issued.token), true);
  assert.equal(getOutboxMessageForToken(db, issued.id).id, message.id);
  db.close();
});

test('verification tokens default to 24 hours and are typed account_verification', () => {
  const db = openDb();
  const clock = makeClock('2026-03-01T00:00:00.000Z');
  const issued = issueVerificationToken(db, {
    userId: 'user-2',
    recipient: '  ali@example.org  ',
    now: clock.now,
  });

  assert.equal(issued.purpose, TOKEN_PURPOSE.ACCOUNT_VERIFICATION);
  assert.equal(issued.recipient, 'ali@example.org', 'recipient is trimmed before storage');
  assert.equal(issued.createdAt, '2026-03-01T00:00:00.000Z');
  assert.equal(issued.expiresAt, '2026-03-02T00:00:00.000Z');
  assert.equal(DEFAULT_TOKEN_TTL_SECONDS.account_verification, 86400);

  const [message] = listOutboxMessages(db);
  assert.equal(message.recipient, 'ali@example.org');
  assert.equal(message.type, 'account_verification');
  assert.equal(message.expiresAt, '2026-03-02T00:00:00.000Z');

  const consumed = consumeVerificationToken(db, issued.token, { now: clock.now });
  assert.equal(consumed.userId, 'user-2');
  assert.equal(consumed.purpose, 'account_verification');
  db.close();
});

test('each issued token writes exactly one outbox record and the database enforces uniqueness', () => {
  const db = openDb();
  const clock = makeClock();
  const issued = [];
  for (let index = 0; index < 4; index += 1) {
    issued.push(
      issueToken(db, {
        userId: `user-${index}`,
        recipient: `user${index}@example.com`,
        purpose: index % 2 === 0 ? 'account_verification' : 'password_recovery',
        now: clock.now,
      }),
    );
  }

  assert.equal(countRows(db, AUTH_TOKENS_TABLE), 4);
  assert.equal(countRows(db, LOCAL_OUTBOX_TABLE), 4);

  const messages = listOutboxMessages(db);
  assert.equal(messages.length, 4);
  for (const token of issued) {
    const matching = messages.filter((message) => message.tokenId === token.id);
    assert.equal(matching.length, 1, `token ${token.id} must map to one outbox record`);
    assert.equal(matching[0].recipient, token.recipient);
    assert.equal(matching[0].type, token.purpose);
    assert.equal(matching[0].expiresAt, token.expiresAt);
    assert.equal(messages.filter((m) => m.recipient === token.recipient).length, 1);
  }
  // Every raw token is distinct.
  assert.equal(new Set(issued.map((token) => token.token)).size, 4);

  // A second outbox row for the same token is rejected by the schema.
  const [first] = issued;
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO ${LOCAL_OUTBOX_TABLE}
             (id, token_id, user_id, recipient, type, subject, body, status, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'dup-outbox',
          first.id,
          first.userId,
          first.recipient,
          first.purpose,
          's',
          'b',
          'pending',
          first.createdAt,
          first.expiresAt,
        ),
    /UNIQUE/i,
  );
  assert.equal(countRows(db, LOCAL_OUTBOX_TABLE), 4);

  // Filters return the expected subsets.
  assert.equal(listOutboxMessages(db, { recipient: 'user1@example.com' }).length, 1);
  assert.equal(listOutboxMessages(db, { type: 'password_recovery' }).length, 2);
  assert.equal(listOutboxMessages(db, { userId: 'user-3' }).length, 1);
  assert.equal(listOutboxMessages(db, { tokenId: issued[2].id }).length, 1);
  db.close();
});

test('invalid issuance writes nothing: no token row and no outbox row', () => {
  const db = openDb();
  const clock = makeClock();
  ensureAuthTokenSchema(db);

  const valid = { userId: 'user-1', recipient: 'ok@example.com', now: clock.now };

  assert.throws(
    () => issueToken(db, { ...valid, purpose: 'password_recovery', recipient: 'not-an-address' }),
    RangeError,
  );
  assert.throws(
    () => issueToken(db, { ...valid, purpose: 'password_recovery', recipient: 'a@b\nBcc: x@y.z' }),
    RangeError,
  );
  assert.throws(
    () => issueToken(db, { ...valid, purpose: 'password_recovery', recipient: '' }),
    RangeError,
  );
  assert.throws(
    () => issueToken(db, { ...valid, purpose: 'password_recovery', recipient: 42 }),
    TypeError,
  );
  assert.throws(
    () => issueToken(db, { ...valid, purpose: 'unknown_purpose' }),
    RangeError,
  );
  assert.throws(
    () => issueToken(db, { ...valid, purpose: 'password_recovery', userId: '' }),
    RangeError,
  );
  assert.throws(
    () => issueToken(db, { ...valid, purpose: 'password_recovery', ttlSeconds: 0 }),
    RangeError,
  );
  assert.throws(
    () => issueToken(db, { ...valid, purpose: 'password_recovery', ttlSeconds: 1.5 }),
    TypeError,
  );
  assert.throws(
    () => issueToken(db, { ...valid, purpose: 'password_recovery', now: () => new Date('nope') }),
    TypeError,
  );
  assert.throws(() => issueToken(db, null), TypeError);

  assert.equal(countRows(db, AUTH_TOKENS_TABLE), 0);
  assert.equal(countRows(db, LOCAL_OUTBOX_TABLE), 0);
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Single-use consumption                                                     */
/* -------------------------------------------------------------------------- */

test('a recovery token can be consumed once and a second use fails', () => {
  const db = openDb();
  const clock = makeClock();
  const issued = issuePasswordRecoveryToken(db, {
    userId: 'user-1',
    recipient: 'sara@example.com',
    now: clock.now,
  });

  clock.advance(5 * 60 * 1000);
  const consumed = consumeToken(db, issued.token, {
    purpose: TOKEN_PURPOSE.PASSWORD_RECOVERY,
    now: clock.now,
  });
  assert.equal(consumed.id, issued.id);
  assert.equal(consumed.userId, 'user-1');
  assert.equal(consumed.recipient, 'sara@example.com');
  assert.equal(consumed.consumedAt, '2026-03-01T10:05:00.000Z');
  assert.equal(consumed.expiresAt, issued.expiresAt);

  const [row] = tokenRows(db);
  assert.equal(row.consumed_at, '2026-03-01T10:05:00.000Z');

  // Second use: typed already-used error, and the consumed_at stamp is unchanged.
  let caught = null;
  try {
    consumeToken(db, issued.token, { purpose: TOKEN_PURPOSE.PASSWORD_RECOVERY, now: clock.now });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof TokenAlreadyUsedError);
  assert.ok(caught instanceof AuthTokenError);
  assert.ok(isAuthTokenError(caught));
  assert.equal(caught.code, 'TOKEN_ALREADY_USED');
  assert.equal(caught.consumedAt, '2026-03-01T10:05:00.000Z');
  assert.equal(caught.message.includes(issued.token), false, 'errors must not echo the token');
  assert.equal(tokenRows(db)[0].consumed_at, '2026-03-01T10:05:00.000Z');

  // Third use still fails the same way.
  assert.throws(
    () => consumeToken(db, issued.token, { now: clock.now }),
    TokenAlreadyUsedError,
  );
  db.close();
});

test('consuming a token of another account leaves other tokens usable', () => {
  const db = openDb();
  const clock = makeClock();
  const first = issuePasswordRecoveryToken(db, {
    userId: 'user-1',
    recipient: 'one@example.com',
    now: clock.now,
  });
  const second = issuePasswordRecoveryToken(db, {
    userId: 'user-2',
    recipient: 'two@example.com',
    now: clock.now,
  });

  consumeToken(db, first.token, { now: clock.now });
  assert.throws(() => consumeToken(db, first.token, { now: clock.now }), TokenAlreadyUsedError);
  const consumedSecond = consumeToken(db, second.token, { now: clock.now });
  assert.equal(consumedSecond.userId, 'user-2');
  assert.equal(countRows(db, LOCAL_OUTBOX_TABLE), 2, 'consumption must not write outbox rows');
  db.close();
});

test('unknown and malformed token text is rejected with typed or argument errors', () => {
  const db = openDb();
  const clock = makeClock();
  // Initialise schema through an issuance, then probe unknown values.
  issueVerificationToken(db, {
    userId: 'user-1',
    recipient: 'one@example.com',
    now: clock.now,
  });

  const unknown = ['not-a-real-token', 'A'.repeat(43), 'deadbeef'];
  for (const value of unknown) {
    let caught = null;
    try {
      consumeToken(db, value, { now: clock.now });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof TokenNotFoundError, `expected TokenNotFoundError for ${value}`);
    assert.equal(caught.code, 'TOKEN_NOT_FOUND');
    assert.ok(caught instanceof AuthTokenError);
    assert.equal(caught.message.includes(value), false);
  }

  for (const bad of [null, undefined, 42, {}, []]) {
    assert.throws(() => consumeToken(db, bad, { now: clock.now }), TypeError);
  }
  assert.throws(() => consumeToken(db, '', { now: clock.now }), RangeError);
  assert.throws(() => consumeToken(db, 'x'.repeat(MAX_TOKEN_LENGTH + 1), { now: clock.now }), RangeError);
  assert.throws(() => consumeToken(db, 'ok', null), TypeError);
  assert.throws(() => consumeToken(db, 'ok', { purpose: 'bogus', now: clock.now }), RangeError);
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Expiry                                                                     */
/* -------------------------------------------------------------------------- */

test('an expired recovery token is rejected with a typed error and stays unconsumed', () => {
  const db = openDb();
  const clock = makeClock('2026-03-01T10:00:00.000Z');
  const issued = issuePasswordRecoveryToken(db, {
    userId: 'user-1',
    recipient: 'sara@example.com',
    ttlSeconds: 600,
    now: clock.now,
  });
  assert.equal(issued.expiresAt, '2026-03-01T10:10:00.000Z');

  // Exactly at expiry is already expired.
  clock.set('2026-03-01T10:10:00.000Z');
  let caught = null;
  try {
    consumeToken(db, issued.token, { now: clock.now });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof TokenExpiredError);
  assert.ok(caught instanceof AuthTokenError);
  assert.ok(isAuthTokenError(caught));
  assert.equal(caught.code, 'TOKEN_EXPIRED');
  assert.equal(caught.expiresAt, '2026-03-01T10:10:00.000Z');
  assert.equal(caught.message.includes(issued.token), false);

  // The failed attempt did not consume the row.
  assert.equal(tokenRows(db)[0].consumed_at, null);

  // Well past expiry: still the same typed error.
  clock.set('2026-03-02T00:00:00.000Z');
  assert.throws(() => consumeToken(db, issued.token, { now: clock.now }), TokenExpiredError);
  assert.equal(tokenRows(db)[0].consumed_at, null);
  db.close();
});

test('a token is still valid one millisecond before expiry and verification tokens expire too', () => {
  const db = openDb();
  const clock = makeClock('2026-03-01T10:00:00.000Z');
  const recovery = issuePasswordRecoveryToken(db, {
    userId: 'user-1',
    recipient: 'sara@example.com',
    ttlSeconds: 60,
    now: clock.now,
  });
  clock.set('2026-03-01T10:00:59.999Z');
  assert.equal(consumeToken(db, recovery.token, { now: clock.now }).userId, 'user-1');

  const verificationClock = makeClock('2026-03-01T10:00:00.000Z');
  const verification = issueVerificationToken(db, {
    userId: 'user-2',
    recipient: 'ali@example.com',
    now: verificationClock.now,
  });
  verificationClock.advance(24 * 60 * 60 * 1000 + 1);
  assert.throws(
    () => consumeVerificationToken(db, verification.token, { now: verificationClock.now }),
    TokenExpiredError,
  );
  db.close();
});

test('a valid token used for the wrong purpose fails typed and is not consumed', () => {
  const db = openDb();
  const clock = makeClock();
  const recovery = issuePasswordRecoveryToken(db, {
    userId: 'user-1',
    recipient: 'sara@example.com',
    now: clock.now,
  });
  const verification = issueVerificationToken(db, {
    userId: 'user-1',
    recipient: 'sara@example.com',
    now: clock.now,
  });

  let caught = null;
  try {
    consumeVerificationToken(db, recovery.token, { now: clock.now });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof TokenPurposeMismatchError);
  assert.equal(caught.code, 'TOKEN_PURPOSE_MISMATCH');
  assert.equal(caught.expected, 'account_verification');
  assert.equal(caught.actual, 'password_recovery');

  // Both tokens remain usable for their real purposes.
  assert.equal(consumeToken(db, recovery.token, { now: clock.now }).purpose, 'password_recovery');
  assert.equal(consumeVerificationToken(db, verification.token, { now: clock.now }).purpose, 'account_verification');
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Sessions and password reset completion                                     */
/* -------------------------------------------------------------------------- */

test('completing a reset consumes the token, applies the new hash and invalidates existing sessions', () => {
  const db = openDb();
  const clock = makeClock('2026-03-01T10:00:00.000Z');

  const aliceSessionOne = createSession(db, { userId: 'alice', now: clock.now });
  const aliceSessionTwo = createSession(db, { userId: 'alice', ttlSeconds: 600, now: clock.now });
  const bobSession = createSession(db, { userId: 'bob', now: clock.now });
  assert.equal(isSessionActive(db, aliceSessionOne.token, { now: clock.now }), true);
  assert.equal(isSessionActive(db, aliceSessionTwo.token, { now: clock.now }), true);
  assert.equal(isSessionActive(db, bobSession.token, { now: clock.now }), true);

  const issued = issuePasswordRecoveryToken(db, {
    userId: 'alice',
    recipient: 'alice@example.com',
    now: clock.now,
  });

  const newHash = hashPasswordSync('New-Recovery-Pass-2026!', FAST_HASH);
  const applied = [];
  clock.advance(60 * 1000);

  const result = completePasswordReset(db, {
    token: issued.token,
    newPasswordHash: newHash,
    now: clock.now,
    applyPassword: (userId, passwordHash) => {
      applied.push({ userId, passwordHash });
    },
  });

  assert.deepEqual(result, {
    userId: 'alice',
    tokenId: issued.id,
    consumedAt: '2026-03-01T10:01:00.000Z',
    sessionsInvalidated: 2,
  });
  assert.deepEqual(applied, [{ userId: 'alice', passwordHash: newHash }]);

  // Token is consumed: second completion with the same token fails typed.
  assert.throws(
    () =>
      completePasswordReset(db, {
        token: issued.token,
        newPasswordHash: newHash,
        now: clock.now,
      }),
    TokenAlreadyUsedError,
  );

  // Every pre-existing session for alice is revoked, with a recorded reason.
  const aliceSessions = listSessionsForUser(db, 'alice');
  assert.equal(aliceSessions.length, 2);
  for (const session of aliceSessions) {
    assert.equal(session.revokedAt, '2026-03-01T10:01:00.000Z');
    assert.equal(session.revokedReason, PASSWORD_RESET_SESSION_REASON);
  }
  assert.equal(isSessionActive(db, aliceSessionOne.token, { now: clock.now }), false);
  assert.equal(isSessionActive(db, aliceSessionTwo.token, { now: clock.now }), false);
  assert.equal(verifySession(db, aliceSessionOne.token, { now: clock.now }), null);
  assert.equal(getSessionById(db, aliceSessionOne.id).revokedAt, '2026-03-01T10:01:00.000Z');

  // Other accounts' sessions are untouched.
  assert.equal(isSessionActive(db, bobSession.token, { now: clock.now }), true);
  assert.equal(getSessionById(db, bobSession.id).revokedAt, null);
  assert.equal(listSessionsForUser(db, 'bob').length, 1);

  // A session created after the reset is valid.
  const fresh = createSession(db, { userId: 'alice', now: clock.now });
  assert.equal(isSessionActive(db, fresh.token, { now: clock.now }), true);

  // Session tokens are stored hashed, never raw.
  for (const row of sessionRows(db)) {
    assert.notEqual(row.token_hash, aliceSessionOne.token);
    assert.notEqual(row.token_hash, bobSession.token);
    assert.equal(row.token_hash.startsWith('sha256'), false);
    assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  }
  db.close();
});

test('completing a reset rolls back token consumption and session revocation when applying the password fails', () => {
  const db = openDb();
  const clock = makeClock();
  const session = createSession(db, { userId: 'alice', now: clock.now });
  const issued = issuePasswordRecoveryToken(db, {
    userId: 'alice',
    recipient: 'alice@example.com',
    now: clock.now,
  });
  const newHash = hashPasswordSync('Another-Pass-2026!', FAST_HASH);

  const boom = new Error('account store unavailable');
  assert.throws(
    () =>
      completePasswordReset(db, {
        token: issued.token,
        newPasswordHash: newHash,
        now: clock.now,
        applyPassword: () => {
          throw boom;
        },
      }),
    (error) => error === boom,
  );

  // Nothing changed: token unconsumed, session active, no revocation stamp.
  assert.equal(tokenRows(db)[0].consumed_at, null);
  assert.equal(isSessionActive(db, session.token, { now: clock.now }), true);
  assert.equal(getSessionById(db, session.id).revokedAt, null);

  // The same token still works once the account store recovers.
  const result = completePasswordReset(db, {
    token: issued.token,
    newPasswordHash: newHash,
    now: clock.now,
  });
  assert.equal(result.sessionsInvalidated, 1);
  assert.equal(isSessionActive(db, session.token, { now: clock.now }), false);
  db.close();
});

test('password reset rejects plaintext or malformed hashes before touching state', () => {
  const db = openDb();
  const clock = makeClock();
  const session = createSession(db, { userId: 'alice', now: clock.now });
  const issued = issuePasswordRecoveryToken(db, {
    userId: 'alice',
    recipient: 'alice@example.com',
    now: clock.now,
  });

  const badHashes = [
    'PlaintextPassword-2026!',
    '',
    'scrypt$N=1024,r=8,p=1,l=64$notbase64$',
    'not-a-hash',
    null,
    42,
  ];
  for (const bad of badHashes) {
    assert.throws(
      () => completePasswordReset(db, { token: issued.token, newPasswordHash: bad, now: clock.now }),
      TypeError,
      `expected TypeError for ${String(bad)}`,
    );
  }
  assert.throws(
    () =>
      completePasswordReset(db, {
        token: issued.token,
        newPasswordHash: hashPasswordSync('ok-password', FAST_HASH),
        applyPassword: 'not-a-function',
        now: clock.now,
      }),
    TypeError,
  );
  assert.throws(() => completePasswordReset(db, null), TypeError);

  assert.equal(tokenRows(db)[0].consumed_at, null);
  assert.equal(isSessionActive(db, session.token, { now: clock.now }), true);
  db.close();
});

test('a verification token cannot complete a password reset and vice versa', () => {
  const db = openDb();
  const clock = makeClock();
  const session = createSession(db, { userId: 'alice', now: clock.now });
  const verification = issueVerificationToken(db, {
    userId: 'alice',
    recipient: 'alice@example.com',
    now: clock.now,
  });
  const newHash = hashPasswordSync('Reset-Only-Pass-2026!', FAST_HASH);

  let caught = null;
  try {
    completePasswordReset(db, { token: verification.token, newPasswordHash: newHash, now: clock.now });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof TokenPurposeMismatchError);
  assert.equal(caught.code, 'TOKEN_PURPOSE_MISMATCH');

  assert.equal(tokenRows(db)[0].consumed_at, null);
  assert.equal(isSessionActive(db, session.token, { now: clock.now }), true);

  // The verification token is still usable for verification.
  assert.equal(consumeVerificationToken(db, verification.token, { now: clock.now }).userId, 'alice');
  db.close();
});

test('recovery tokens cannot be consumed as verification tokens via the reset path either', () => {
  const db = openDb();
  const clock = makeClock();
  const issued = issuePasswordRecoveryToken(db, {
    userId: 'bob',
    recipient: 'bob@example.com',
    now: clock.now,
  });
  assert.throws(
    () => consumeVerificationToken(db, issued.token, { now: clock.now }),
    TokenPurposeMismatchError,
  );
  // Purpose-neutral consume still works, returning the actual purpose.
  assert.equal(consumeToken(db, issued.token, { now: clock.now }).purpose, 'password_recovery');
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Session lifecycle                                                          */
/* -------------------------------------------------------------------------- */

test('sessions expire, can be revoked individually, and never expose raw tokens in storage', () => {
  const db = openDb();
  const clock = makeClock('2026-03-01T10:00:00.000Z');
  const session = createSession(db, { userId: 'alice', ttlSeconds: 100, now: clock.now });

  assert.equal(session.userId, 'alice');
  assert.equal(session.createdAt, '2026-03-01T10:00:00.000Z');
  assert.equal(session.expiresAt, '2026-03-01T10:01:40.000Z');
  assert.equal(DEFAULT_SESSION_TTL_SECONDS, 30 * 24 * 60 * 60);
  assert.equal(session.tokenHash, sha256(session.token));
  assert.equal(sessionRows(db)[0].token_hash.startsWith(session.token), false);

  // Active before expiry, gone at exactly expiry.
  clock.set('2026-03-01T10:01:39.999Z');
  assert.equal(isSessionActive(db, session.token, { now: clock.now }), true);
  clock.set('2026-03-01T10:01:40.000Z');
  assert.equal(isSessionActive(db, session.token, { now: clock.now }), false);
  assert.equal(verifySession(db, session.token, { now: clock.now }), null);

  // Revocation is idempotent and only counts sessions that were not yet revoked.
  assert.equal(invalidateSessionsForUser(db, 'alice', { now: clock.now, reason: 'logout' }), 1);
  assert.equal(invalidateSessionsForUser(db, 'alice', { now: clock.now, reason: 'logout' }), 0);
  assert.equal(getSessionById(db, session.id).revokedReason, 'logout');
  assert.equal(invalidateSessionsForUser(db, 'nobody', { now: clock.now }), 0);

  // Unknown session tokens simply verify as inactive.
  assert.equal(isSessionActive(db, 'unknown-session-token', { now: clock.now }), false);
  assert.equal(verifySession(db, 'unknown-session-token', { now: clock.now }), null);
  assert.equal(getSessionById(db, 'missing-id'), null);
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Module invariants                                                          */
/* -------------------------------------------------------------------------- */

test('public constants are stable and frozen', () => {
  assert.deepEqual(TOKEN_PURPOSES, ['account_verification', 'password_recovery']);
  assert.equal(Object.isFrozen(TOKEN_PURPOSE), true);
  assert.equal(Object.isFrozen(TOKEN_PURPOSES), true);
  assert.equal(Object.isFrozen(DEFAULT_TOKEN_TTL_SECONDS), true);
  assert.equal(TOKEN_BYTES, 32);
  assert.equal(AUTH_TOKENS_TABLE, 'auth_tokens');
  assert.equal(LOCAL_OUTBOX_TABLE, 'local_outbox');
  assert.equal(AUTH_SESSIONS_TABLE, 'auth_sessions');
  assert.equal(PASSWORD_RESET_SESSION_REASON, 'password_reset');
});

test('ensureAuthTokenSchema is idempotent and creates no rows', () => {
  const db = openDb();
  ensureAuthTokenSchema(db);
  ensureAuthTokenSchema(db);
  for (const table of [AUTH_TOKENS_TABLE, LOCAL_OUTBOX_TABLE, AUTH_SESSIONS_TABLE]) {
    const found = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
    assert.equal(found?.name, table);
    assert.equal(countRows(db, table), 0);
  }
  db.close();
});

/* -------------------------------------------------------------------------- */
/* Source scan: no external mail transport                                    */
/* -------------------------------------------------------------------------- */

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC_ROOT = path.join(REPO_ROOT, 'src');
const SOURCE_EXTENSIONS = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|sql)$/;

function listFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full));
    else if (SOURCE_EXTENSIONS.test(entry.name)) files.push(full);
  }
  return files.sort();
}

test('no mail transport module or third-party mail provider is referenced in source or manifests', () => {
  // Third-party mail delivery services and transport libraries that must not
  // appear anywhere in the shipped source, scripts or package manifest.
  const forbidden = /nodemailer|mailgun|sendgrid|postmark|mailersend|sparkpost|aws-sdk\/client-ses|\bsmtp\b/i;

  const targets = [
    ...listFiles(SRC_ROOT),
    path.join(REPO_ROOT, 'package.json'),
    ...listFiles(path.join(REPO_ROOT, 'scripts')),
  ];
  assert.ok(targets.includes(path.join(REPO_ROOT, 'package.json')));
  assert.ok(
    targets.includes(
      path.join(SRC_ROOT, 'server', 'domain', 'auth', 'tokens.ts'),
    ),
    'the scan must include the tokens module',
  );

  const findings = [];
  for (const file of targets) {
    const text = readFileSync(file, 'utf8');
    const match = forbidden.exec(text);
    if (match !== null) {
      findings.push({ file: path.relative(REPO_ROOT, file), match: match[0] });
    }
  }
  assert.deepEqual(findings, [], 'mail transport references found: ' + JSON.stringify(findings));

  // The tokens module delivers only through the local outbox table: it never
  // opens a socket or spawns a transport process.
  const tokensSource = readFileSync(
    path.join(SRC_ROOT, 'server', 'domain', 'auth', 'tokens.ts'),
    'utf8',
  );
  assert.doesNotMatch(tokensSource, /node:(?:net|tls|http|https|dgram|child_process)['"]/);
  assert.doesNotMatch(tokensSource, /\bfetch\s*\(/);
  assert.match(tokensSource, /local_outbox/);
});
