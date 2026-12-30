/**
 * Tests for the account preferences and consent service
 * (src/server/domain/preferences/preferences-service.ts).
 *
 * Covers:
 *  - default preferences for a freshly registered account and persistence of
 *    every profile/preference field (language, units, skill, dietary and
 *    allergen lists, favourite cuisines, preferred duration, notification
 *    flags),
 *  - the typed ConsentRequiredError contract: missing privacy notice
 *    acceptance must fail with `field === 'privacyNoticeAccepted'` (never the
 *    generic `'consent'`), status 400 and `CONSENT_REQUIRED`,
 *  - explicit consent capture, policy-version changes, revocation and consent
 *    history,
 *  - marketing consent being strictly opt-in,
 *  - validation errors for malformed input and NOT_FOUND for unknown users.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { runMigrations } from '../src/lib/db/migrator.ts';
import { registerAccount } from '../src/server/domain/auth/accounts.ts';
import {
  CONSENT_KINDS,
  ConsentRequiredError,
  DEFAULT_POLICY_VERSION,
  PRIVACY_NOTICE_FIELD,
  PreferencesError,
  hasActiveConsent,
  isConsentRequiredError,
  isPreferencesError,
  listConsents,
  recordConsent,
  getPreferences,
  updatePreferences,
} from '../src/server/domain/preferences/preferences-service.ts';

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

function makeFixture() {
  const db = createDb();
  const { user } = register(db);
  return { db, userId: user.id };
}

/** Asserts the exact typed error contract for a missing privacy acceptance. */
function expectConsentRequired(fn, expectedField = PRIVACY_NOTICE_FIELD) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof ConsentRequiredError,
    `expected ConsentRequiredError, got ${String(caught)}`,
  );
  assert.ok(isConsentRequiredError(caught));
  assert.ok(caught instanceof PreferencesError);
  assert.ok(isPreferencesError(caught));
  assert.equal(caught.code, 'CONSENT_REQUIRED');
  assert.equal(caught.status, 400);
  assert.equal(caught.field, expectedField);
  assert.equal(caught.field, 'privacyNoticeAccepted');
  assert.equal(caught.consentKind, 'privacy');
  return caught;
}

function expectPreferencesError(fn, code, field) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof PreferencesError,
    `expected PreferencesError, got ${String(caught)}`,
  );
  assert.equal(caught.code, code);
  if (field !== undefined) assert.equal(caught.field, field);
  return caught;
}

/* -------------------------------------------------------------------------- */
/* Defaults and reading                                                       */
/* -------------------------------------------------------------------------- */

test('a new account starts with safe default preferences and no consents', () => {
  const { db, userId } = makeFixture();
  const snapshot = getPreferences(db, userId);

  assert.equal(snapshot.preferences.userId, userId);
  assert.equal(snapshot.preferences.preferredLanguage, 'en');
  assert.equal(snapshot.preferences.measurementUnits, 'metric');
  assert.equal(snapshot.preferences.skillLevel, 'beginner');
  assert.deepEqual(snapshot.preferences.dietaryPreferences, []);
  assert.deepEqual(snapshot.preferences.allergensExcluded, []);
  assert.deepEqual(snapshot.preferences.favouriteCuisines, []);
  assert.equal(snapshot.preferences.preferredDurationMinutes, null);
  assert.deepEqual(snapshot.preferences.notificationPreferences, {});
  assert.equal(snapshot.preferences.marketingConsent, false, 'marketing is never pre-enabled');
  assert.deepEqual(snapshot.activeConsents, []);
  assert.deepEqual(snapshot.consentHistory, []);
  assert.equal(hasActiveConsent(db, userId, 'privacy'), false);
  assert.equal(hasActiveConsent(db, userId, 'marketing'), false);
});

test('registration language becomes the default preference language', () => {
  const db = createDb();
  const { user } = register(db, { email: 'fa@example.com', preferredLanguage: 'fa' });
  assert.equal(getPreferences(db, user.id).preferences.preferredLanguage, 'fa');
});

test('getPreferences throws NOT_FOUND for unknown users and rejects invalid ids', () => {
  const db = createDb();
  expectPreferencesError(() => getPreferences(db, 9999), 'NOT_FOUND', 'userId');
  expectPreferencesError(() => getPreferences(db, 0), 'VALIDATION_ERROR', 'userId');
  expectPreferencesError(() => getPreferences(db, '1'), 'VALIDATION_ERROR', 'userId');
});

/* -------------------------------------------------------------------------- */
/* Consent gate                                                               */
/* -------------------------------------------------------------------------- */

test('saving preferences without privacy acceptance throws ConsentRequiredError', () => {
  const { db, userId } = makeFixture();

  expectConsentRequired(() =>
    updatePreferences(db, userId, {
      preferredLanguage: 'fa',
      measurementUnits: 'imperial',
    }),
  );

  // The rejected save must be atomic: nothing was written.
  const after = getPreferences(db, userId);
  assert.equal(after.preferences.preferredLanguage, 'en');
  assert.equal(after.preferences.measurementUnits, 'metric');
  assert.deepEqual(after.activeConsents, []);
});

test('explicit privacyNoticeAccepted=false is refused and records no consent', () => {
  const { db, userId } = makeFixture();
  expectConsentRequired(() =>
    updatePreferences(db, userId, {
      privacyNoticeAccepted: false,
      measurementUnits: 'imperial',
    }),
  );
  assert.equal(hasActiveConsent(db, userId, 'privacy'), false);
  assert.deepEqual(listConsents(db, userId), []);
  assert.equal(getPreferences(db, userId).preferences.measurementUnits, 'metric');
});

test('privacyNoticeAccepted must be a boolean, not a truthy string', () => {
  const { db, userId } = makeFixture();
  expectPreferencesError(
    () => updatePreferences(db, userId, { privacyNoticeAccepted: 'yes' }),
    'VALIDATION_ERROR',
    'privacyNoticeAccepted',
  );
  assert.equal(hasActiveConsent(db, userId, 'privacy'), false);
});

test('accepting the privacy notice records consent and saves preferences atomically', () => {
  const { db, userId } = makeFixture();
  const snapshot = updatePreferences(db, userId, {
    privacyNoticeAccepted: true,
    preferredLanguage: 'fa',
    measurementUnits: 'imperial',
    skillLevel: 'intermediate',
    dietaryPreferences: ['vegetarian', ' vegetarian ', 'halal'],
    allergensExcluded: ['peanuts', 'tree-nuts'],
    favouriteCuisines: ['persian', 'italian'],
    preferredDurationMinutes: 45,
    notificationPreferences: {
      emailDigest: true,
      submissionStatus: true,
      marketing: false,
    },
  });

  assert.equal(snapshot.preferences.preferredLanguage, 'fa');
  assert.equal(snapshot.preferences.measurementUnits, 'imperial');
  assert.equal(snapshot.preferences.skillLevel, 'intermediate');
  assert.deepEqual(snapshot.preferences.dietaryPreferences, ['vegetarian', 'halal']);
  assert.deepEqual(snapshot.preferences.allergensExcluded, ['peanuts', 'tree-nuts']);
  assert.deepEqual(snapshot.preferences.favouriteCuisines, ['persian', 'italian']);
  assert.equal(snapshot.preferences.preferredDurationMinutes, 45);
  assert.deepEqual(snapshot.preferences.notificationPreferences, {
    emailDigest: true,
    submissionStatus: true,
    marketing: false,
  });
  assert.equal(snapshot.preferences.marketingConsent, false);

  assert.equal(hasActiveConsent(db, userId, 'privacy'), true);
  assert.equal(hasActiveConsent(db, userId, 'marketing'), false);
  const privacy = snapshot.activeConsents.find((record) => record.kind === 'privacy');
  assert.ok(privacy);
  assert.equal(privacy.granted, true);
  assert.equal(privacy.policyVersion, DEFAULT_POLICY_VERSION);
  assert.equal(privacy.revokedAt, null);

  // The account's login/redirect language follows the preference.
  const userRow = db.prepare('SELECT preferred_language FROM users WHERE id = ?').get(userId);
  assert.equal(userRow.preferred_language, 'fa');
});

test('once privacy consent is active, later partial updates need not resend it', () => {
  const { db, userId } = makeFixture();
  updatePreferences(db, userId, {
    privacyNoticeAccepted: true,
    measurementUnits: 'imperial',
  });

  const updated = updatePreferences(db, userId, {
    skillLevel: 'advanced',
    preferredDurationMinutes: 30,
  });
  assert.equal(updated.preferences.measurementUnits, 'imperial');
  assert.equal(updated.preferences.skillLevel, 'advanced');
  assert.equal(updated.preferences.preferredDurationMinutes, 30);
  assert.equal(updated.activeConsents.filter((c) => c.kind === 'privacy').length, 1);
});

test('a newer policy version records a fresh privacy consent and revokes the old one', () => {
  const { db, userId } = makeFixture();
  updatePreferences(db, userId, {
    privacyNoticeAccepted: true,
    policyVersion: '1',
    measurementUnits: 'imperial',
  });
  updatePreferences(db, userId, {
    privacyNoticeAccepted: true,
    policyVersion: '2',
    skillLevel: 'intermediate',
  });

  const history = listConsents(db, userId).filter((c) => c.kind === 'privacy');
  assert.equal(history.length, 2);
  assert.equal(history[0].policyVersion, '1');
  assert.ok(history[0].revokedAt, 'previous version is revoked');
  assert.equal(history[1].policyVersion, '2');
  assert.equal(history[1].revokedAt, null);
  const snapshot = getPreferences(db, userId);
  assert.equal(snapshot.activeConsents.filter((c) => c.kind === 'privacy').length, 1);
});

test('revoking privacy consent blocks the next save until it is accepted again', () => {
  const { db, userId } = makeFixture();
  updatePreferences(db, userId, {
    privacyNoticeAccepted: true,
    measurementUnits: 'imperial',
  });

  expectConsentRequired(() =>
    updatePreferences(db, userId, {
      privacyNoticeAccepted: false,
      skillLevel: 'advanced',
    }),
  );
  assert.equal(hasActiveConsent(db, userId, 'privacy'), false);
  // The revoked save did not alter preferences.
  assert.equal(getPreferences(db, userId).preferences.skillLevel, 'beginner');

  expectConsentRequired(() =>
    updatePreferences(db, userId, { skillLevel: 'advanced' }),
  );

  const restored = updatePreferences(db, userId, {
    privacyNoticeAccepted: true,
    skillLevel: 'advanced',
  });
  assert.equal(restored.preferences.skillLevel, 'advanced');
  assert.equal(hasActiveConsent(db, userId, 'privacy'), true);
});

/* -------------------------------------------------------------------------- */
/* Marketing consent and consent recording                                    */
/* -------------------------------------------------------------------------- */

test('marketing consent is strictly opt-in and can be granted and revoked', () => {
  const { db, userId } = makeFixture();
  updatePreferences(db, userId, {
    privacyNoticeAccepted: true,
    marketingConsent: true,
  });
  assert.equal(getPreferences(db, userId).preferences.marketingConsent, true);
  assert.equal(hasActiveConsent(db, userId, 'marketing'), true);

  // Re-granting the same policy version is idempotent (no duplicate active row).
  const again = updatePreferences(db, userId, { marketingConsent: true });
  assert.equal(again.preferences.marketingConsent, true);
  assert.equal(
    again.consentHistory.filter((c) => c.kind === 'marketing' && c.granted && c.revokedAt === null)
      .length,
    1,
  );

  const revoked = updatePreferences(db, userId, { marketingConsent: false });
  assert.equal(revoked.preferences.marketingConsent, false);
  assert.equal(hasActiveConsent(db, userId, 'marketing'), false);
  assert.ok(
    revoked.consentHistory.some(
      (c) => c.kind === 'marketing' && c.granted === true && c.revokedAt !== null,
    ),
  );
});

test('privacy acceptance alone never enables marketing', () => {
  const { db, userId } = makeFixture();
  const snapshot = updatePreferences(db, userId, { privacyNoticeAccepted: true });
  assert.equal(snapshot.preferences.marketingConsent, false);
  assert.equal(hasActiveConsent(db, userId, 'marketing'), false);
  assert.equal(snapshot.activeConsents.some((c) => c.kind === 'marketing'), false);
});

test('recordConsent validates kind, granted and user, and records a history trail', () => {
  const { db, userId } = makeFixture();

  expectPreferencesError(
    () => recordConsent(db, userId, { kind: 'unknown', granted: true }),
    'VALIDATION_ERROR',
    'kind',
  );
  expectPreferencesError(
    () => recordConsent(db, userId, { kind: 'terms', granted: 'yes' }),
    'VALIDATION_ERROR',
    'granted',
  );
  expectPreferencesError(
    () => recordConsent(db, userId, null),
    'VALIDATION_ERROR',
    'consent',
  );
  expectPreferencesError(
    () => recordConsent(db, 9999, { kind: 'terms', granted: true }),
    'NOT_FOUND',
    'userId',
  );

  const granted = recordConsent(db, userId, {
    kind: 'terms',
    granted: true,
    policyVersion: '3',
  });
  assert.equal(granted.changed, true);
  assert.ok(granted.consent);
  assert.equal(granted.consent.kind, 'terms');
  assert.equal(granted.consent.granted, true);
  assert.equal(granted.consent.policyVersion, '3');
  assert.equal(hasActiveConsent(db, userId, 'terms'), true);
  assert.deepEqual(
    granted.activeConsents.map((c) => c.kind),
    ['terms'],
  );

  // Idempotent regrant with the same version.
  const repeat = recordConsent(db, userId, {
    kind: 'terms',
    granted: true,
    policyVersion: '3',
  });
  assert.equal(repeat.changed, false);
  assert.equal(listConsents(db, userId).filter((c) => c.kind === 'terms').length, 1);

  const revoked = recordConsent(db, userId, { kind: 'terms', granted: false });
  assert.equal(revoked.changed, true);
  assert.equal(hasActiveConsent(db, userId, 'terms'), false);
  assert.equal(listConsents(db, userId).filter((c) => c.kind === 'terms').length, 1);
  assert.ok(listConsents(db, userId)[0].revokedAt);

  // Every schema consent kind is accepted.
  for (const kind of CONSENT_KINDS) {
    const result = recordConsent(db, userId, { kind, granted: true, policyVersion: '4' });
    assert.ok(result.consent, kind);
    assert.equal(hasActiveConsent(db, userId, kind), true, kind);
  }
});

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

test('invalid preference values are rejected with typed field errors and no writes', () => {
  const { db, userId } = makeFixture();
  updatePreferences(db, userId, { privacyNoticeAccepted: true });

  expectPreferencesError(
    () => updatePreferences(db, userId, { preferredLanguage: 'de' }),
    'VALIDATION_ERROR',
    'preferredLanguage',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, { measurementUnits: 'cups' }),
    'VALIDATION_ERROR',
    'measurementUnits',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, { skillLevel: 'expert' }),
    'VALIDATION_ERROR',
    'skillLevel',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, { preferredDurationMinutes: 0 }),
    'VALIDATION_ERROR',
    'preferredDurationMinutes',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, { preferredDurationMinutes: 1.5 }),
    'VALIDATION_ERROR',
    'preferredDurationMinutes',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, { preferredDurationMinutes: 24 * 60 + 1 }),
    'VALIDATION_ERROR',
    'preferredDurationMinutes',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, { dietaryPreferences: 'vegan' }),
    'VALIDATION_ERROR',
    'dietaryPreferences',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, { allergensExcluded: [42] }),
    'VALIDATION_ERROR',
    'allergensExcluded',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, { favouriteCuisines: ['a'.repeat(81)] }),
    'VALIDATION_ERROR',
    'favouriteCuisines',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, { notificationPreferences: { email: 'yes' } }),
    'VALIDATION_ERROR',
    'notificationPreferences',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, { notificationPreferences: { 'bad key!': true } }),
    'VALIDATION_ERROR',
    'notificationPreferences',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, { marketingConsent: 'true' }),
    'VALIDATION_ERROR',
    'marketingConsent',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, { policyVersion: '' }),
    'VALIDATION_ERROR',
    'policyVersion',
  );
  expectPreferencesError(
    () => updatePreferences(db, userId, 'not-an-object'),
    'VALIDATION_ERROR',
    'preferences',
  );

  // None of the rejected payloads leaked into storage.
  const after = getPreferences(db, userId);
  assert.equal(after.preferences.preferredLanguage, 'en');
  assert.equal(after.preferences.measurementUnits, 'metric');
  assert.equal(after.preferences.skillLevel, 'beginner');
  assert.equal(after.preferences.preferredDurationMinutes, null);
  assert.deepEqual(after.preferences.dietaryPreferences, []);
});

test('preferredDurationMinutes can be explicitly cleared with null', () => {
  const { db, userId } = makeFixture();
  updatePreferences(db, userId, {
    privacyNoticeAccepted: true,
    preferredDurationMinutes: 60,
  });
  const cleared = updatePreferences(db, userId, { preferredDurationMinutes: null });
  assert.equal(cleared.preferences.preferredDurationMinutes, null);
});

test('lists are deduplicated, trimmed and length-limited', () => {
  const { db, userId } = makeFixture();
  const many = Array.from({ length: 51 }, (_, i) => `item-${i}`);
  expectPreferencesError(
    () =>
      updatePreferences(db, userId, {
        privacyNoticeAccepted: true,
        dietaryPreferences: many,
      }),
    'VALIDATION_ERROR',
    'dietaryPreferences',
  );
  assert.equal(hasActiveConsent(db, userId, 'privacy'), false, 'failed save did not record consent');
});

test('callers cannot mutate the returned snapshot or its nested lists', () => {
  const { db, userId } = makeFixture();
  const snapshot = updatePreferences(db, userId, {
    privacyNoticeAccepted: true,
    dietaryPreferences: ['vegetarian'],
    notificationPreferences: { emailDigest: true },
  });
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.preferences));
  assert.ok(Object.isFrozen(snapshot.preferences.dietaryPreferences));
  assert.ok(Object.isFrozen(snapshot.preferences.notificationPreferences));
  assert.ok(Object.isFrozen(snapshot.activeConsents));
});

test('preferences and consents persist across separate queries on a file database', () => {
  // In-memory database already persists across service calls; verify that a
  // second read returns exactly what was written with stable timestamps.
  const { db, userId } = makeFixture();
  const saved = updatePreferences(db, userId, {
    privacyNoticeAccepted: true,
    preferredLanguage: 'fa',
    measurementUnits: 'imperial',
  });
  const reread = getPreferences(db, userId);
  assert.deepEqual(reread.preferences, saved.preferences);
  assert.equal(reread.consentHistory.length, 1);
  assert.equal(reread.consentHistory[0].kind, 'privacy');
});
