/**
 * Session persistence tests for the cooking surface: the pure session state
 * is written to and restored from a storage-adapter double
 * (`createMemoryStorage`), including a simulated reload where a brand-new
 * store instance reads the same backing storage. The real localStorage
 * browser path uses the same `OfflineStorageAdapter` code.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  OFFLINE_STORAGE_KEYS,
  createMemoryStorage,
} from '../src/server/pwa/offline-storage.ts';
import {
  createCookingSessionStore,
} from '../src/server/domain/cooking/persistence.ts';
import {
  cookingSessionReducer,
  createCookingSession,
  getStepTimerId,
} from '../src/server/domain/cooking/session.ts';

const T0 = '2026-12-29T10:00:00.000Z';

function clock(start = Date.parse(T0)) {
  let tick = 0;
  return () => new Date(start + tick++ * 1000);
}

function makeState() {
  let state = createCookingSession({
    recipeId: 'ghormeh-sabzi',
    locale: 'fa',
    title: 'قورمه‌سبزی',
    totalSteps: 5,
    servings: 4,
    now: T0,
  });
  state = cookingSessionReducer(state, { type: 'NEXT_STEP', now: T0 });
  state = cookingSessionReducer(state, { type: 'NEXT_STEP', now: T0 });
  state = cookingSessionReducer(state, { type: 'TOGGLE_INGREDIENT', ingredientId: 'ing-1', now: T0 });
  state = cookingSessionReducer(state, { type: 'TOGGLE_INGREDIENT', ingredientId: 'ing-3', now: T0 });
  state = cookingSessionReducer(state, {
    type: 'START_TIMER',
    timer: { id: getStepTimerId('step-3'), label: 'زمان‌سنج مرحله ۳', durationSeconds: 600 },
    now: T0,
  });
  state = cookingSessionReducer(state, {
    type: 'TICK_TIMER',
    timerId: getStepTimerId('step-3'),
    elapsedSeconds: 75,
    now: T0,
  });
  state = cookingSessionReducer(state, {
    type: 'START_TIMER',
    timer: { id: getStepTimerId('step-2'), label: 'Timer step 2', durationSeconds: 120 },
    now: T0,
  });
  state = cookingSessionReducer(state, {
    type: 'PAUSE_TIMER',
    timerId: getStepTimerId('step-2'),
    now: T0,
  });
  return state;
}

test('session state is written to the storage adapter and survives a simulated reload', () => {
  const storage = createMemoryStorage();
  const writer = createCookingSessionStore(storage, { now: clock() });
  const state = makeState();

  const saved = writer.save(state);
  assert.equal(saved.recipeId, 'ghormeh-sabzi');
  assert.equal(saved.locale, 'fa');
  assert.equal(saved.currentStepIndex, 2);
  assert.equal(saved.totalSteps, 5);
  assert.equal(saved.servings, 4);
  assert.equal(saved.status, 'in_progress');
  assert.deepEqual([...saved.checkedIngredientIds], ['ing-1', 'ing-3']);
  assert.deepEqual(saved.timers.map((timer) => [timer.id, timer.status, timer.remainingSeconds]), [
    ['timer-step-3', 'running', 525],
    ['timer-step-2', 'paused', 120],
  ]);

  // The record is real JSON under the documented offline-storage key.
  const raw = storage.getItem(`${OFFLINE_STORAGE_KEYS.cookingSessionPrefix}ghormeh-sabzi`);
  assert.ok(raw !== null, 'session must be persisted under the cooking-session key');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.currentStepIndex, 2);
  assert.deepEqual(parsed.checkedIngredientIds, ['ing-1', 'ing-3']);

  // Simulated reload: copy only the serialized entries into a fresh storage
  // object, so no in-memory state is shared with the writer.
  const sessionKey = `${OFFLINE_STORAGE_KEYS.cookingSessionPrefix}ghormeh-sabzi`;
  const indexKey = OFFLINE_STORAGE_KEYS.cookingSessionIndex;
  const reloadedStorage = createMemoryStorage({
    [sessionKey]: storage.getItem(sessionKey),
    [indexKey]: storage.getItem(indexKey),
  });
  const reader = createCookingSessionStore(reloadedStorage, {
    now: clock(Date.parse(T0) + 60_000),
  });
  const restored = reader.load('ghormeh-sabzi', {
    totalSteps: 5,
    title: 'قورمه‌سبزی',
    locale: 'fa',
    ingredientIds: ['ing-1', 'ing-2', 'ing-3'],
    stepIds: ['step-1', 'step-2', 'step-3', 'step-4', 'step-5'],
  });
  assert.ok(restored !== null, 'a stored session must be restored after reload');
  assert.equal(restored.recipeId, state.recipeId);
  assert.equal(restored.locale, state.locale);
  assert.equal(restored.title, state.title);
  assert.equal(restored.status, state.status);
  assert.equal(restored.currentStepIndex, 2);
  assert.equal(restored.totalSteps, 5);
  assert.equal(restored.servings, 4);
  assert.equal(restored.startedAt, state.startedAt);
  assert.deepEqual([...restored.checkedIngredientIds], ['ing-1', 'ing-3']);
  assert.equal(restored.timers.length, 2);
  assert.equal(restored.timers[0].remainingSeconds, 525);
  assert.equal(restored.timers[0].status, 'running');
  assert.equal(restored.timers[1].status, 'paused');
});

test('restored session continues with the reducer after reload', () => {
  const storage = createMemoryStorage();
  const writer = createCookingSessionStore(storage, { now: clock() });
  writer.save(makeState());

  const reader = createCookingSessionStore(storage, { now: clock(Date.parse(T0) + 5000) });
  const restored = reader.load('ghormeh-sabzi');
  assert.ok(restored !== null);

  let next = cookingSessionReducer(restored, { type: 'NEXT_STEP' });
  assert.equal(next.currentStepIndex, 3);
  next = cookingSessionReducer(next, { type: 'TICK_TIMERS', elapsedSeconds: 25 });
  const running = next.timers.find((timer) => timer.id === 'timer-step-3');
  const paused = next.timers.find((timer) => timer.id === 'timer-step-2');
  assert.equal(running.remainingSeconds, 500);
  assert.equal(paused.remainingSeconds, 120, 'paused timer must not tick after reload');

  writer.save(next);
  const again = reader.load('ghormeh-sabzi');
  assert.equal(again.currentStepIndex, 3);
  assert.equal(again.timers.find((timer) => timer.id === 'timer-step-3').remainingSeconds, 500);
});

test('a reload reconciles a shorter recipe and stale checklist entries', () => {
  const storage = createMemoryStorage();
  const writer = createCookingSessionStore(storage, { now: clock() });
  writer.save(makeState());

  const reader = createCookingSessionStore(storage, { now: clock() });
  const restored = reader.load('ghormeh-sabzi', {
    totalSteps: 2,
    ingredientIds: ['ing-1'],
    stepIds: ['step-1', 'step-2'],
  });
  assert.ok(restored !== null);
  assert.equal(restored.currentStepIndex, 1);
  assert.equal(restored.totalSteps, 2);
  assert.deepEqual([...restored.checkedIngredientIds], ['ing-1']);
  assert.deepEqual(restored.timers.map((timer) => timer.id), ['timer-step-2']);
});

test('loading an absent, corrupt or foreign session returns null safely', () => {
  const storage = createMemoryStorage();
  const store = createCookingSessionStore(storage, { now: clock() });
  assert.equal(store.load('never-started'), null);
  assert.equal(store.load(''), null);
  assert.equal(store.load('__proto__'), null);

  storage.setItem(
    `${OFFLINE_STORAGE_KEYS.cookingSessionPrefix}broken`,
    '{ not valid json',
  );
  assert.equal(store.load('broken'), null);

  storage.setItem(
    `${OFFLINE_STORAGE_KEYS.cookingSessionPrefix}wrong-version`,
    JSON.stringify({ schemaVersion: 99, recipeId: 'wrong-version' }),
  );
  assert.equal(store.load('wrong-version'), null);

  // Sessions are keyed per recipe and do not leak across recipes.
  store.save(makeState());
  assert.ok(store.load('ghormeh-sabzi') !== null);
  assert.equal(store.load('spaghetti-carbonara'), null);
});

test('saving updates the stored session and clearing removes it', () => {
  const storage = createMemoryStorage();
  const store = createCookingSessionStore(storage, { now: clock() });
  const state = makeState();
  store.save(state);
  const moved = cookingSessionReducer(state, { type: 'PREVIOUS_STEP' });
  store.save(moved);
  const loaded = store.load('ghormeh-sabzi');
  assert.equal(loaded.currentStepIndex, 1);
  assert.equal(loaded.startedAt, state.startedAt, 'startedAt is preserved across saves');

  assert.equal(store.clear('ghormeh-sabzi'), true);
  assert.equal(store.load('ghormeh-sabzi'), null);
  assert.equal(store.clear('ghormeh-sabzi'), false);

  // A completed session is persisted with its status.
  store.save(cookingSessionReducer(moved, { type: 'COMPLETE_SESSION' }));
  assert.equal(store.load('ghormeh-sabzi').status, 'completed');
});
