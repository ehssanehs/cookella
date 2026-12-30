/**
 * Tests for admin-editable runtime configuration
 * (src/server/repositories/admin-config.repository.ts and
 * src/server/domain/admin/permissions.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runSeed } from '../scripts/seed.ts';
import {
  AdminAuthorizationError,
  ROLE_PERMISSIONS,
  hasAdminPermission,
  permissionsForRole,
  assertAdminPermission,
} from '../src/server/domain/admin/permissions.ts';
import {
  AdminConfigRepository,
  ConfigError,
  isConfigError,
} from '../src/server/repositories/admin-config.repository.ts';
import { listAuditLog } from '../src/server/repositories/audit.repository.ts';

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-admin-config-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  runSeed({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  return { db, dbPath };
}

function userId(db, email) {
  return Number(db.prepare('SELECT id FROM users WHERE email = ?').get(email).id);
}

function actor(db, email, role) {
  return { id: userId(db, email), role };
}

function rawValue(db, key) {
  return db.prepare('SELECT value FROM config WHERE key = ?').get(key)?.value;
}

test('fresh seeded database exposes editable access restrictions and AI limits', (t) => {
  const { db } = seededDatabase(t);
  const repo = new AdminConfigRepository(db);

  const access = repo.readAccessRestrictions();
  assert.equal(access.maintenanceMode, false);
  assert.equal(access.registrationEnabled, true);
  assert.equal(access.submissionsEnabled, true);
  assert.equal(access.guestBrowsingEnabled, true);
  assert.deepEqual([...access.blockedCountries], []);

  const ai = repo.readAiSettings();
  assert.equal(ai.enabled, true);
  assert.equal(ai.freeDailyLimit, 5);
  assert.equal(ai.premiumDailyLimit, 100);
  assert.equal(ai.defaultMaxAttempts, 3);
  assert.deepEqual(
    { ...ai.features },
    {
      assistant: true,
      recipe_generation: true,
      substitution: true,
      meal_planning: true,
      image_recognition: true,
    },
  );
});

test('changing a configuration value takes effect on the very next read without a restart', (t) => {
  const { db } = seededDatabase(t);
  const admin = actor(db, 'admin@cookella.example', 'super_admin');
  const repo = new AdminConfigRepository(db);

  assert.equal(repo.getValue('ai_free_daily_limit', -1), 5);
  assert.equal(repo.readAiSettings().freeDailyLimit, 5);

  // Same repository instance — no new connection, no cache invalidation hook.
  const updated = repo.set(admin, { key: 'ai_free_daily_limit', value: 12 });
  assert.equal(updated.value, 12);
  assert.equal(updated.valueType, 'number');
  assert.equal(updated.updatedBy, admin.id);
  assert.equal(repo.getValue('ai_free_daily_limit', -1), 12);
  assert.equal(repo.readAiSettings().freeDailyLimit, 12);
  assert.equal(rawValue(db, 'ai_free_daily_limit'), '12');

  // A fresh repository instance over the same handle observes it as well.
  const second = new AdminConfigRepository(db);
  assert.equal(second.readAiSettings().freeDailyLimit, 12);

  // Boolean feature switches and the master switch.
  repo.set(admin, { key: 'ai_enabled', value: false });
  assert.equal(repo.readAiSettings().enabled, false);
  repo.set(admin, { key: 'ai_enabled', value: true });
  assert.equal(repo.readAiSettings().enabled, true);
  repo.set(admin, { key: 'ai_recipe_generation_enabled', value: false });
  const ai = repo.readAiSettings();
  assert.equal(ai.features.recipe_generation, false);
  assert.equal(ai.features.assistant, true);

  // Access restrictions.
  repo.set(admin, { key: 'registration_enabled', value: false });
  assert.equal(repo.readAccessRestrictions().registrationEnabled, false);
  repo.set(admin, { key: 'maintenance_mode', value: true });
  assert.equal(repo.readAccessRestrictions().maintenanceMode, true);
  repo.set(admin, {
    key: 'access_blocked_countries',
    value: ['ir', 'XX', ' ir '],
    valueType: 'json',
  });
  assert.deepEqual([...repo.readAccessRestrictions().blockedCountries], ['IR', 'XX']);

  // Audit trail records each change with before/after state.
  const audit = listAuditLog(db, {
    action: 'config.update',
    entityId: 'ai_free_daily_limit',
  });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actorId, admin.id);
  assert.equal(audit[0].entityType, 'config');
  assert.equal(audit[0].beforeState.value, 5);
  assert.equal(audit[0].afterState.value, 12);
  assert.equal(audit[0].createdAt, updated.updatedAt);
});

test('new configuration keys can be created with inferred or explicit types and JSON round-trips', (t) => {
  const { db } = seededDatabase(t);
  const contentAdmin = actor(db, 'admin@cookella.example', 'content_admin');
  const repo = new AdminConfigRepository(db);

  const stringEntry = repo.set(contentAdmin, {
    key: 'promo.banner',
    value: 'Welcome',
    category: 'site',
    description: 'Homepage banner copy',
    isPublic: true,
  });
  assert.equal(stringEntry.valueType, 'string');
  assert.equal(stringEntry.value, 'Welcome');
  assert.equal(stringEntry.category, 'site');
  assert.equal(stringEntry.isPublic, true);
  assert.equal(repo.get('promo.banner').value, 'Welcome');

  const numberEntry = repo.set(contentAdmin, { key: 'max.page.size', value: 24 });
  assert.equal(numberEntry.valueType, 'number');
  assert.equal(repo.getValue('max.page.size', 0), 24);

  const boolEntry = repo.set(contentAdmin, { key: 'flag.enabled', value: true });
  assert.equal(boolEntry.valueType, 'boolean');
  assert.equal(repo.getValue('flag.enabled', false), true);

  const jsonEntry = repo.setJson(contentAdmin, 'ai_routing', {
    assistant: { provider: 'local', model: 'local-deterministic' },
  });
  assert.equal(jsonEntry.valueType, 'json');
  assert.deepEqual(repo.getValue('ai_routing', null), {
    assistant: { provider: 'local', model: 'local-deterministic' },
  });

  // Redaction: non-public config values are not copied into audit rows.
  repo.set(contentAdmin, {
    key: 'secret.value',
    value: 'do-not-log-me',
    isPublic: false,
  });
  const audit = listAuditLog(db, { action: 'config.create', entityId: 'secret.value' });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].afterState.redacted, true);
  assert.equal(audit[0].afterState.value, undefined);
  assert.equal(JSON.stringify(audit[0].afterState).includes('do-not-log-me'), false);

  // list() filters.
  const publicEntries = repo.list({ publicOnly: true });
  assert.ok(publicEntries.every((entry) => entry.isPublic));
  assert.ok(publicEntries.some((entry) => entry.key === 'promo.banner'));
  assert.ok(!publicEntries.some((entry) => entry.key === 'secret.value'));
  const accessEntries = repo.list({ category: 'access' });
  assert.deepEqual(
    accessEntries.map((entry) => entry.key).sort(),
    [
      'access_blocked_countries',
      'guest_browsing_enabled',
      'registration_enabled',
      'submissions_enabled',
    ],
  );
  const searched = repo.list({ search: 'daily' });
  assert.ok(searched.some((entry) => entry.key === 'ai_free_daily_limit'));
  assert.ok(searched.some((entry) => entry.key === 'ai_premium_daily_limit'));
});

test('unauthorized roles cannot modify configuration values and nothing is written', (t) => {
  const { db } = seededDatabase(t);
  const repo = new AdminConfigRepository(db);

  const beforeValue = rawValue(db, 'ai_free_daily_limit');
  const beforeAudit = listAuditLog(db, { entityType: 'config' }).length;

  const forbidden = [
    actor(db, 'editor@cookella.example', 'editor'),
    actor(db, 'moderator@cookella.example', 'moderator'),
    actor(db, 'translator@cookella.example', 'translator'),
    { id: 999, role: 'support' },
    { id: 999, role: 'creator_manager' },
    { id: 999, role: 'creator' },
    { id: 999, role: 'user' },
    { id: 999, role: 'ghost_admin' },
    { id: 0, role: 'super_admin' },
    { id: '1', role: 'super_admin' },
    null,
    undefined,
  ];

  for (const candidate of forbidden) {
    assert.throws(
      () => repo.set(candidate, { key: 'ai_free_daily_limit', value: 999 }),
      (error) =>
        error instanceof AdminAuthorizationError &&
        error.code === 'FORBIDDEN' &&
        isConfigError(error) === false,
      `expected FORBIDDEN for ${JSON.stringify(candidate)}`,
    );
    assert.throws(
      () => repo.set(candidate, { key: 'brand.new.key', value: 'x' }),
      (error) => error instanceof AdminAuthorizationError,
    );
  }

  assert.equal(rawValue(db, 'ai_free_daily_limit'), beforeValue);
  assert.equal(rawValue(db, 'brand.new.key'), undefined);
  assert.equal(listAuditLog(db, { entityType: 'config' }).length, beforeAudit);

  // Permission matrix is explicit and frozen.
  assert.equal(Object.isFrozen(ROLE_PERMISSIONS), true);
  assert.equal(hasAdminPermission('super_admin', 'config.write'), true);
  assert.equal(hasAdminPermission('content_admin', 'config.write'), true);
  assert.equal(hasAdminPermission('editor', 'config.write'), false);
  assert.equal(hasAdminPermission('moderator', 'config.write'), false);
  assert.equal(hasAdminPermission('translator', 'config.write'), false);
  assert.equal(hasAdminPermission('support', 'config.write'), false);
  assert.equal(hasAdminPermission('creator_manager', 'config.write'), false);
  assert.equal(hasAdminPermission('user', 'config.write'), false);
  assert.equal(hasAdminPermission('creator', 'config.write'), false);
  assert.equal(hasAdminPermission('nonexistent', 'config.write'), false);
  assert.deepEqual([...permissionsForRole('user')], []);
  assert.throws(
    () => assertAdminPermission({ id: 1, role: 'editor' }, 'config.write'),
    AdminAuthorizationError,
  );

  // Authorized roles succeed and are recorded in the audit trail.
  const contentAdmin = actor(db, 'admin@cookella.example', 'content_admin');
  const superAdmin = actor(db, 'admin@cookella.example', 'super_admin');
  assert.equal(repo.set(contentAdmin, { key: 'ai_free_daily_limit', value: 7 }).value, 7);
  assert.equal(repo.set(superAdmin, { key: 'ai_free_daily_limit', value: 9 }).value, 9);
  assert.equal(rawValue(db, 'ai_free_daily_limit'), '9');
  assert.equal(
    listAuditLog(db, { action: 'config.update', entityId: 'ai_free_daily_limit' }).length,
    2,
  );
});

test('invalid configuration writes are rejected with typed errors and leave state untouched', (t) => {
  const { db } = seededDatabase(t);
  const admin = actor(db, 'admin@cookella.example', 'super_admin');
  const repo = new AdminConfigRepository(db);
  const auditBefore = listAuditLog(db, { entityType: 'config' }).length;

  const cases = [
    [{ key: 'Bad Key', value: 'x' }, 'INVALID_KEY'],
    [{ key: '', value: 'x' }, 'INVALID_KEY'],
    [{ key: 'ai_free_daily_limit', value: 'five' }, 'INVALID_VALUE'],
    [{ key: 'ai_free_daily_limit', value: Number.NaN }, 'INVALID_VALUE'],
    [{ key: 'ai_enabled', value: 'yes' }, 'INVALID_VALUE'],
    [{ key: 'ai_free_daily_limit', value: 5, valueType: 'float' }, 'INVALID_VALUE_TYPE'],
    [{ key: 'new.key', value: 'x', category: '   ' }, 'INVALID_CATEGORY'],
    [{ key: 'new.key', value: 'x', isPublic: 'yes' }, 'INVALID_VALUE'],
    [{ key: 'new.key', value: () => 1, valueType: 'json' }, 'INVALID_VALUE'],
  ];

  for (const [input, code] of cases) {
    assert.throws(
      () => repo.set(admin, input),
      (error) =>
        error instanceof ConfigError &&
        error.code === code &&
        isConfigError(error),
      `expected ${code} for ${JSON.stringify(input)}`,
    );
  }

  assert.equal(rawValue(db, 'ai_free_daily_limit'), '5');
  assert.equal(rawValue(db, 'new.key'), undefined);
  assert.equal(listAuditLog(db, { entityType: 'config' }).length, auditBefore);
});
