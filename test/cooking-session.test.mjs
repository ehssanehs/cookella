/**
 * Unit tests for the pure cooking-session model
 * (`src/server/domain/cooking/session.ts`) and the bilingual dictionary
 * (`src/server/domain/cooking/strings.ts`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  COOKING_STRINGS,
  formatCookingMessage,
  getCookingStrings,
} from '../src/server/domain/cooking/strings.ts';
import {
  canGoNext,
  canGoPrevious,
  clampStepIndex,
  cookingSessionReducer,
  createCookingSession,
  formatTimerSeconds,
  getProgressPercent,
  getStepTimer,
  getStepTimerId,
  restoreCookingSession,
} from '../src/server/domain/cooking/session.ts';

const NOW = '2026-12-29T10:00:00.000Z';

function makeSession(totalSteps = 4) {
  return createCookingSession({
    recipeId: 'ghormeh-sabzi',
    locale: 'en',
    title: 'Ghormeh Sabzi',
    totalSteps,
    servings: 4,
    now: NOW,
  });
}

function startStepTimer(state, stepId = 'step-1', seconds = 480) {
  return cookingSessionReducer(state, {
    type: 'START_TIMER',
    timer: { id: getStepTimerId(stepId), label: 'Timer for step 1', durationSeconds: seconds },
    now: NOW,
  });
}

/* -------------------------------------------------------------------------- */
/* Creation and navigation                                                    */
/* -------------------------------------------------------------------------- */

test('a new session starts at the first step with 25% progress for four steps', () => {
  const session = makeSession(4);
  assert.equal(session.currentStepIndex, 0);
  assert.equal(session.totalSteps, 4);
  assert.equal(session.status, 'in_progress');
  assert.equal(session.recipeId, 'ghormeh-sabzi');
  assert.equal(session.locale, 'en');
  assert.equal(session.startedAt, NOW);
  assert.equal(getProgressPercent(session), 25);
  assert.equal(canGoPrevious(session), false);
  assert.equal(canGoNext(session), true);
});

test('NEXT_STEP moves forward and clamps at the final step', () => {
  let session = makeSession(4);
  session = cookingSessionReducer(session, { type: 'NEXT_STEP', now: NOW });
  assert.equal(session.currentStepIndex, 1);
  session = cookingSessionReducer(session, { type: 'NEXT_STEP', now: NOW });
  assert.equal(session.currentStepIndex, 2);
  session = cookingSessionReducer(session, { type: 'NEXT_STEP', now: NOW });
  assert.equal(session.currentStepIndex, 3);
  assert.equal(canGoNext(session), false);

  const atEnd = cookingSessionReducer(session, { type: 'NEXT_STEP', now: NOW });
  assert.equal(atEnd.currentStepIndex, 3, 'next beyond the last step must clamp');
  assert.equal(atEnd, session, 'a clamped action returns the same state');
});

test('PREVIOUS_STEP moves backward and clamps at the first step', () => {
  let session = makeSession(4);
  session = cookingSessionReducer(session, { type: 'NEXT_STEP', now: NOW });
  session = cookingSessionReducer(session, { type: 'NEXT_STEP', now: NOW });
  assert.equal(session.currentStepIndex, 2);

  session = cookingSessionReducer(session, { type: 'PREVIOUS_STEP', now: NOW });
  assert.equal(session.currentStepIndex, 1);
  session = cookingSessionReducer(session, { type: 'PREVIOUS_STEP', now: NOW });
  assert.equal(session.currentStepIndex, 0);

  const atStart = cookingSessionReducer(session, { type: 'PREVIOUS_STEP', now: NOW });
  assert.equal(atStart.currentStepIndex, 0, 'previous before the first step must clamp');
  assert.equal(atStart, session);
});

test('GO_TO_STEP clamps out-of-range indexes', () => {
  const session = makeSession(4);
  assert.equal(cookingSessionReducer(session, { type: 'GO_TO_STEP', index: 2 }).currentStepIndex, 2);
  assert.equal(cookingSessionReducer(session, { type: 'GO_TO_STEP', index: 99 }).currentStepIndex, 3);
  assert.equal(cookingSessionReducer(session, { type: 'GO_TO_STEP', index: -5 }).currentStepIndex, 0);
  assert.equal(cookingSessionReducer(session, { type: 'GO_TO_STEP', index: 2.9 }).currentStepIndex, 2);
  assert.equal(cookingSessionReducer(session, { type: 'GO_TO_STEP', index: Number.NaN }).currentStepIndex, 0);
});

test('clampStepIndex handles empty and invalid recipes', () => {
  assert.equal(clampStepIndex(0, 0), 0);
  assert.equal(clampStepIndex(5, 0), 0);
  assert.equal(clampStepIndex(5, 3), 2);
  assert.equal(clampStepIndex(-1, 3), 0);
  assert.equal(clampStepIndex(Number.POSITIVE_INFINITY, 3), 0);
});

test('an empty recipe stays at step 0 with 0% progress', () => {
  let session = makeSession(0);
  assert.equal(session.currentStepIndex, 0);
  assert.equal(getProgressPercent(session), 0);
  assert.equal(canGoNext(session), false);
  assert.equal(canGoPrevious(session), false);
  session = cookingSessionReducer(session, { type: 'NEXT_STEP' });
  session = cookingSessionReducer(session, { type: 'PREVIOUS_STEP' });
  assert.equal(session.currentStepIndex, 0);
});

test('progress reflects completion of the current step position', () => {
  let session = makeSession(4);
  const seen = [];
  for (let i = 0; i < 4; i += 1) {
    seen.push(getProgressPercent(session));
    session = cookingSessionReducer(session, { type: 'NEXT_STEP' });
  }
  assert.deepEqual(seen, [25, 50, 75, 100]);
  // More steps than percent boundaries still round to whole numbers.
  assert.equal(getProgressPercent(makeSession(3)), 33);
});

test('COMPLETE_SESSION marks the session complete and PREVIOUS_STEP resumes it', () => {
  let session = cookingSessionReducer(makeSession(4), { type: 'NEXT_STEP', now: NOW });
  session = cookingSessionReducer(session, { type: 'COMPLETE_SESSION', now: NOW });
  assert.equal(session.status, 'completed');
  assert.equal(session.currentStepIndex, 1);
  assert.equal(cookingSessionReducer(session, { type: 'COMPLETE_SESSION' }), session);
  session = cookingSessionReducer(session, { type: 'PREVIOUS_STEP', now: NOW });
  assert.equal(session.status, 'in_progress');
  assert.equal(session.currentStepIndex, 0);
});

/* -------------------------------------------------------------------------- */
/* Ingredient checklist and servings                                          */
/* -------------------------------------------------------------------------- */

test('TOGGLE_INGREDIENT adds and removes checklist entries without duplicates', () => {
  let session = makeSession();
  session = cookingSessionReducer(session, { type: 'TOGGLE_INGREDIENT', ingredientId: 'ing-1' });
  assert.deepEqual([...session.checkedIngredientIds], ['ing-1']);
  session = cookingSessionReducer(session, { type: 'TOGGLE_INGREDIENT', ingredientId: 'ing-2' });
  assert.deepEqual([...session.checkedIngredientIds], ['ing-1', 'ing-2']);
  session = cookingSessionReducer(session, { type: 'TOGGLE_INGREDIENT', ingredientId: 'ing-1' });
  assert.deepEqual([...session.checkedIngredientIds], ['ing-2']);
  const unchanged = cookingSessionReducer(session, { type: 'TOGGLE_INGREDIENT', ingredientId: '  ' });
  assert.equal(unchanged, session);
});

test('SET_SERVINGS accepts positive numbers and clears invalid values', () => {
  let session = cookingSessionReducer(makeSession(), { type: 'SET_SERVINGS', servings: 6 });
  assert.equal(session.servings, 6);
  session = cookingSessionReducer(session, { type: 'SET_SERVINGS', servings: 0 });
  assert.equal(session.servings, null);
});

/* -------------------------------------------------------------------------- */
/* Timers                                                                     */
/* -------------------------------------------------------------------------- */

test('step timer start, pause, resume, reset and completion flow', () => {
  let session = makeSession();
  assert.equal(getStepTimer(session, 'step-1'), null);

  session = startStepTimer(session, 'step-1', 480);
  let timer = getStepTimer(session, 'step-1');
  assert.equal(timer.status, 'running');
  assert.equal(timer.durationSeconds, 480);
  assert.equal(timer.remainingSeconds, 480);
  assert.equal(getStepTimer(session, 'step-2'), null, 'timers are per step');

  // Starting an already-running timer is a no-op.
  const same = startStepTimer(session, 'step-1', 480);
  assert.equal(same, session);

  // Pause.
  session = cookingSessionReducer(session, { type: 'PAUSE_TIMER', timerId: timer.id });
  timer = getStepTimer(session, 'step-1');
  assert.equal(timer.status, 'paused');

  // Ticking a paused timer does nothing.
  const pausedTick = cookingSessionReducer(session, { type: 'TICK_TIMER', timerId: timer.id, elapsedSeconds: 30 });
  assert.equal(pausedTick, session);

  // Resume and tick.
  session = cookingSessionReducer(session, { type: 'RESUME_TIMER', timerId: timer.id });
  assert.equal(getStepTimer(session, 'step-1').status, 'running');
  session = cookingSessionReducer(session, { type: 'TICK_TIMER', timerId: timer.id, elapsedSeconds: 60 });
  assert.equal(getStepTimer(session, 'step-1').remainingSeconds, 420);

  // Reset restores the full duration and pauses the timer.
  session = cookingSessionReducer(session, { type: 'RESET_TIMER', timerId: timer.id });
  timer = getStepTimer(session, 'step-1');
  assert.equal(timer.remainingSeconds, 480);
  assert.equal(timer.status, 'paused');

  // Resume, run past zero: clamped to zero and marked done.
  session = cookingSessionReducer(session, { type: 'RESUME_TIMER', timerId: timer.id });
  session = cookingSessionReducer(session, { type: 'TICK_TIMER', timerId: timer.id, elapsedSeconds: 9999 });
  timer = getStepTimer(session, 'step-1');
  assert.equal(timer.remainingSeconds, 0);
  assert.equal(timer.status, 'done');

  // Done timers ignore further ticks and cannot be resumed.
  const doneTick = cookingSessionReducer(session, { type: 'TICK_TIMER', timerId: timer.id });
  assert.equal(doneTick, session);
  const doneResume = cookingSessionReducer(session, { type: 'RESUME_TIMER', timerId: timer.id });
  assert.equal(doneResume, session);
});

test('TICK_TIMERS advances every running timer and leaves paused ones untouched', () => {
  let session = makeSession();
  session = startStepTimer(session, 'step-1', 10);
  session = startStepTimer(session, 'step-2', 20);
  session = cookingSessionReducer(session, {
    type: 'PAUSE_TIMER',
    timerId: getStepTimerId('step-2'),
  });
  session = cookingSessionReducer(session, { type: 'TICK_TIMERS', elapsedSeconds: 4 });
  assert.equal(getStepTimer(session, 'step-1').remainingSeconds, 6);
  assert.equal(getStepTimer(session, 'step-2').remainingSeconds, 20);
  assert.equal(getStepTimer(session, 'step-2').status, 'paused');
});

test('START_TIMER rejects invalid durations and unknown timer actions are ignored', () => {
  const session = makeSession();
  assert.equal(
    cookingSessionReducer(session, {
      type: 'START_TIMER',
      timer: { id: 'timer-x', label: 'x', durationSeconds: 0 },
    }),
    session,
  );
  assert.equal(
    cookingSessionReducer(session, { type: 'PAUSE_TIMER', timerId: 'missing' }),
    session,
  );
  assert.equal(
    cookingSessionReducer(session, { type: 'RESET_TIMER', timerId: 'missing' }),
    session,
  );
});

test('formatTimerSeconds renders MM:SS and clamps invalid input', () => {
  assert.equal(formatTimerSeconds(0), '00:00');
  assert.equal(formatTimerSeconds(59), '00:59');
  assert.equal(formatTimerSeconds(60), '01:00');
  assert.equal(formatTimerSeconds(480), '08:00');
  assert.equal(formatTimerSeconds(5400), '90:00');
  assert.equal(formatTimerSeconds(-5), '00:00');
  assert.equal(formatTimerSeconds(Number.NaN), '00:00');
});

/* -------------------------------------------------------------------------- */
/* Restore                                                                    */
/* -------------------------------------------------------------------------- */

test('restoreCookingSession clamps indexes and drops stale checklist and timer entries', () => {
  let saved = makeSession(4);
  saved = cookingSessionReducer(saved, { type: 'NEXT_STEP' });
  saved = cookingSessionReducer(saved, { type: 'NEXT_STEP' });
  saved = cookingSessionReducer(saved, { type: 'NEXT_STEP' });
  saved = cookingSessionReducer(saved, { type: 'TOGGLE_INGREDIENT', ingredientId: 'ing-1' });
  saved = cookingSessionReducer(saved, { type: 'TOGGLE_INGREDIENT', ingredientId: 'gone' });
  saved = startStepTimer(saved, 'step-1', 60);
  saved = startStepTimer(saved, 'removed-step', 60);

  const restored = restoreCookingSession(saved, {
    totalSteps: 2,
    title: 'Localized title',
    locale: 'fa',
    ingredientIds: ['ing-1', 'ing-2'],
    stepIds: ['step-1', 'step-2'],
  });
  assert.equal(restored.currentStepIndex, 1, 'index clamped to the current recipe');
  assert.equal(restored.totalSteps, 2);
  assert.equal(restored.title, 'Localized title');
  assert.equal(restored.locale, 'fa');
  assert.deepEqual([...restored.checkedIngredientIds], ['ing-1']);
  assert.deepEqual(restored.timers.map((timer) => timer.id), ['timer-step-1']);
  assert.equal(restored.startedAt, saved.startedAt);

  const clamped = restoreCookingSession({ ...saved, currentStepIndex: 99, totalSteps: 3 });
  assert.equal(clamped.currentStepIndex, 2);
});

/* -------------------------------------------------------------------------- */
/* Localized dictionary                                                       */
/* -------------------------------------------------------------------------- */

test('both locales define every cooking-mode string with Persian labels present', () => {
  const enKeys = Object.keys(COOKING_STRINGS.en).sort();
  const faKeys = Object.keys(COOKING_STRINGS.fa).sort();
  assert.deepEqual(faKeys, enKeys);
  for (const key of enKeys) {
    assert.equal(typeof COOKING_STRINGS.en[key], 'string');
    assert.ok(COOKING_STRINGS.en[key].length > 0, `en.${key} must not be empty`);
    assert.ok(COOKING_STRINGS.fa[key].length > 0, `fa.${key} must not be empty`);
  }
  assert.notEqual(COOKING_STRINGS.fa.nextStep, COOKING_STRINGS.en.nextStep);
  assert.equal(getCookingStrings('fa').previousStep, COOKING_STRINGS.fa.previousStep);
  assert.equal(getCookingStrings('unknown').nextStep, COOKING_STRINGS.en.nextStep);
  assert.equal(
    formatCookingMessage('Step {current} of {total}', { current: 2, total: 5 }),
    'Step 2 of 5',
  );
  assert.equal(formatCookingMessage('Hello {missing}', {}), 'Hello {missing}');
});
