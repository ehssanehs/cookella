'use client';

/**
 * Client cooking-mode surface for `/[locale]/cook/[recipeSlug]` (PRD section 8).
 *
 * One step at a time with previous/next navigation, a progress bar, an
 * ingredient checklist and a per-step timer (start / pause / resume / reset).
 * All state transitions go through the pure `cookingSessionReducer`; the
 * session is restored from and written to `localStorage` through the
 * `OfflineStorageAdapter`-backed store, so a reload (including offline)
 * returns to the same step, checklist and timer remaining time.
 *
 * Accessibility: every action is a native `<button type="button">` with an
 * accessible name, checklist toggles are labelled native checkboxes, the
 * progress indicator exposes `aria-valuenow`, and ArrowLeft/ArrowRight move
 * between steps when focus is not inside a form field. No remote assets are
 * referenced; styling is the same-origin `/styles/cooking-mode.css` loaded by
 * the route.
 */
import { useEffect, useReducer, useState } from 'react';
import type { ChangeEvent } from 'react';

import { formatQuantityWithUnit } from '../../server/domain/units/conversion.ts';
import { resolveLocalStorage } from '../../server/pwa/offline-storage.ts';
import { createCookingSessionStore } from '../../server/domain/cooking/persistence.ts';
import type { CookingRecipe, CookingStep } from '../../server/domain/cooking/recipe.ts';
import {
  canGoNext,
  canGoPrevious,
  cookingSessionReducer,
  createCookingSession,
  formatTimerSeconds,
  getProgressPercent,
  getStepTimer,
  getStepTimerId,
  type CookingSessionAction,
  type CookingSessionState,
  type CookingTimer,
} from '../../server/domain/cooking/session.ts';
import {
  formatCookingMessage,
  getCookingStrings,
  type CookingStrings,
} from '../../server/domain/cooking/strings.ts';

export interface CookingModeProps {
  readonly recipe: CookingRecipe;
}

/** Action payloads accepted by `send`; the reducer stamps `now` itself. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;
type CookingActionInput = DistributiveOmit<CookingSessionAction, 'now'>;

function actionNow(): string {
  return new Date().toISOString();
}

function initSession(recipe: CookingRecipe): CookingSessionState {
  return createCookingSession({
    recipeId: recipe.recipeId,
    locale: recipe.locale,
    title: recipe.title,
    totalSteps: recipe.steps.length,
    servings: recipe.servings,
  });
}

export function CookingMode({ recipe }: CookingModeProps) {
  const strings: CookingStrings = getCookingStrings(recipe.locale);
  const [state, dispatch] = useReducer(
    cookingSessionReducer,
    recipe,
    initSession,
  );
  const [hydrated, setHydrated] = useState(false);

  const send = (action: CookingActionInput) => {
    dispatch({ ...action, now: actionNow() } as CookingSessionAction);
  };

  // Restore a persisted session after mount so server and client markup match.
  useEffect(() => {
    const storage = resolveLocalStorage(window);
    if (storage !== null) {
      const store = createCookingSessionStore(storage);
      const restored = store.load(recipe.recipeId, {
        totalSteps: recipe.steps.length,
        title: recipe.title,
        locale: recipe.locale,
        ingredientIds: recipe.ingredients.map((ingredient) => ingredient.id),
        stepIds: recipe.steps.map((step) => step.id),
      });
      if (restored !== null) {
        dispatch({ type: 'HYDRATE', state: restored });
      }
    }
    setHydrated(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recipe.recipeId, recipe.locale, recipe.title]);

  // Persist every state change once hydration has completed.
  useEffect(() => {
    if (!hydrated) return;
    const storage = resolveLocalStorage(window);
    if (storage === null) return;
    try {
      createCookingSessionStore(storage).save(state);
    } catch {
      // Storage may be full or blocked; cooking continues in memory.
    }
  }, [state, hydrated]);

  // Tick running timers once per second while any timer is running.
  const hasRunningTimer = state.timers.some((timer) => timer.status === 'running');
  useEffect(() => {
    if (!hasRunningTimer) return undefined;
    const interval = window.setInterval(() => {
      dispatch({ type: 'TICK_TIMERS', elapsedSeconds: 1, now: actionNow() });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [hasRunningTimer]);

  // Keyboard shortcuts: arrow keys move between steps outside form fields.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName ?? '';
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable === true
      ) {
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        dispatch({ type: 'NEXT_STEP', now: actionNow() });
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        dispatch({ type: 'PREVIOUS_STEP', now: actionNow() });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const totalSteps = recipe.steps.length;
  const stepIndex = Math.min(Math.max(state.currentStepIndex, 0), Math.max(totalSteps - 1, 0));
  const step: CookingStep | undefined = recipe.steps[stepIndex];
  const percent = getProgressPercent({ ...state, totalSteps });

  const startTimer = (target: CookingStep) => {
    send({
      type: 'START_TIMER',
      timer: {
        id: getStepTimerId(target.id),
        label: formatCookingMessage(strings.timerLabel, { number: target.position }),
        durationSeconds: (target.durationMinutes ?? 1) * 60,
      },
    });
  };
  const pauseTimer = (timerId: string) => send({ type: 'PAUSE_TIMER', timerId });
  const resumeTimer = (timerId: string) => send({ type: 'RESUME_TIMER', timerId });
  const resetTimer = (timerId: string) => send({ type: 'RESET_TIMER', timerId });
  const toggleIngredient = (ingredientId: string) =>
    send({ type: 'TOGGLE_INGREDIENT', ingredientId });
  const onCheckboxChange = (ingredientId: string, event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.checked !== state.checkedIngredientIds.includes(ingredientId)) {
      toggleIngredient(ingredientId);
    }
  };

  const timer: CookingTimer | null = step === undefined ? null : getStepTimer(state, step.id);
  const stepNumber = step?.position ?? 0;

  return (
    <main
      className="cooking-mode"
      lang={recipe.locale}
      dir={recipe.direction}
      data-cooking-surface="true"
      data-recipe-slug={recipe.slug}
      data-locale={recipe.locale}
    >
      <header className="cooking-mode__header">
        <p>
          <a href={`/${recipe.locale}/recipes/${encodeURIComponent(recipe.slug)}`}>
            {strings.backToRecipe}
          </a>
        </p>
        <h1>{recipe.title}</h1>
      </header>

      <section className="cooking-mode__progress-section">
        <div
          className="cooking-mode__progress"
          role="progressbar"
          aria-label={strings.progressLabel}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={formatCookingMessage(strings.progressValue, { percent })}
        >
          <div
            className="cooking-mode__progress-bar"
            style={{ inlineSize: `${percent}%` }}
          />
        </div>
        {totalSteps > 0 ? (
          <p className="cooking-mode__counter">
            {formatCookingMessage(strings.stepCounter, {
              current: stepIndex + 1,
              total: totalSteps,
            })}
          </p>
        ) : null}
      </section>

      {step === undefined ? (
        <section className="cooking-mode__step-panel">
          <p>{strings.noSteps}</p>
        </section>
      ) : (
        <>
          <section
            className="cooking-mode__step-panel"
            aria-labelledby="cooking-step-heading"
          >
            <h2 id="cooking-step-heading">
              {formatCookingMessage(strings.stepHeading, { number: step.position })}
            </h2>
            <p className="cooking-mode__step">{step.instruction}</p>
            {step.durationMinutes !== null ? (
              <p className="cooking-mode__duration">
                {formatCookingMessage(strings.duration, {
                  minutes: step.durationMinutes,
                })}
              </p>
            ) : null}
            {step.tip !== null ? (
              <aside className="cooking-mode__tip">
                <h3>{strings.tipHeading}</h3>
                <p>{step.tip}</p>
              </aside>
            ) : null}
            {step.safetyNote !== null ? (
              <aside className="cooking-mode__safety" role="note">
                <h3>{strings.safetyHeading}</h3>
                <p>{step.safetyNote}</p>
              </aside>
            ) : null}
          </section>

          {step.durationMinutes !== null ? (
            <section
              className="cooking-mode__timer-panel"
              aria-label={strings.timerHeading}
            >
              <p
                className="cooking-mode__timer"
                role="timer"
                aria-live="polite"
                aria-label={formatCookingMessage(strings.timerLabel, {
                  number: stepNumber,
                })}
              >
                {formatTimerSeconds(
                  timer === null
                    ? step.durationMinutes * 60
                    : timer.remainingSeconds,
                )}
              </p>
              {timer !== null && timer.status === 'done' ? (
                <p className="cooking-mode__timer-done" role="status">
                  {formatCookingMessage(strings.timersFinished, {
                    number: stepNumber,
                  })}
                </p>
              ) : null}
              <div className="cooking-mode__actions">
                {timer === null ? (
                  <button
                    type="button"
                    className="cooking-mode__button cooking-mode__button--primary"
                    data-action="timer-start"
                    data-timer-id={getStepTimerId(step.id)}
                    aria-label={formatCookingMessage(strings.timerStartLabel, {
                      number: stepNumber,
                    })}
                    onClick={() => startTimer(step)}
                  >
                    {strings.timerStart}
                  </button>
                ) : null}
                {timer !== null && timer.status === 'running' ? (
                  <button
                    type="button"
                    className="cooking-mode__button cooking-mode__button--primary"
                    data-action="timer-pause"
                    data-timer-id={timer.id}
                    aria-label={formatCookingMessage(strings.timerPauseLabel, {
                      number: stepNumber,
                    })}
                    onClick={() => pauseTimer(timer.id)}
                  >
                    {strings.timerPause}
                  </button>
                ) : null}
                {timer !== null && timer.status === 'paused' ? (
                  <button
                    type="button"
                    className="cooking-mode__button cooking-mode__button--primary"
                    data-action="timer-resume"
                    data-timer-id={timer.id}
                    aria-label={formatCookingMessage(strings.timerResumeLabel, {
                      number: stepNumber,
                    })}
                    onClick={() => resumeTimer(timer.id)}
                  >
                    {strings.timerResume}
                  </button>
                ) : null}
                {timer !== null ? (
                  <button
                    type="button"
                    className="cooking-mode__button"
                    data-action="timer-reset"
                    data-timer-id={timer.id}
                    aria-label={formatCookingMessage(strings.timerResetLabel, {
                      number: stepNumber,
                    })}
                    onClick={() => resetTimer(timer.id)}
                  >
                    {strings.timerReset}
                  </button>
                ) : null}
              </div>
            </section>
          ) : null}
        </>
      )}

      <nav className="cooking-mode__actions" aria-label={strings.navigationLabel}>
        <button
          type="button"
          className="cooking-mode__button"
          data-action="previous"
          aria-label={strings.previousStep}
          aria-disabled={totalSteps > 0 && canGoPrevious({ ...state, totalSteps }) ? undefined : 'true'}
          onClick={() => send({ type: 'PREVIOUS_STEP' })}
        >
          {strings.previousStep}
        </button>
        <button
          type="button"
          className="cooking-mode__button cooking-mode__button--primary"
          data-action="next"
          aria-label={strings.nextStep}
          aria-disabled={canGoNext({ ...state, totalSteps }) ? undefined : 'true'}
          onClick={() => send({ type: 'NEXT_STEP' })}
        >
          {strings.nextStep}
        </button>
      </nav>

      <section
        className="cooking-mode__ingredients"
        aria-labelledby="cooking-ingredients-heading"
      >
        <h2 id="cooking-ingredients-heading">{strings.ingredientsHeading}</h2>
        <ul
          className="cooking-mode__checklist"
          aria-label={strings.ingredientChecklistLabel}
        >
          {recipe.ingredients.map((ingredient, index) => {
            const inputId = `cooking-ingredient-${index + 1}`;
            const checked = state.checkedIngredientIds.includes(ingredient.id);
            const quantity = formatQuantityWithUnit(
              ingredient.quantity,
              ingredient.unit,
              recipe.locale,
            );
            return (
              <li key={ingredient.id}>
                <input
                  type="checkbox"
                  id={inputId}
                  name="checked-ingredients"
                  value={ingredient.id}
                  aria-label={ingredient.name}
                  checked={checked}
                  onChange={(event) => onCheckboxChange(ingredient.id, event)}
                />
                <label htmlFor={inputId}>
                  <span className="cooking-mode__ingredient-name">{ingredient.name}</span>
                  {quantity !== '' ? (
                    <span className="cooking-mode__ingredient-quantity"> {quantity}</span>
                  ) : null}
                  {ingredient.optional ? (
                    <span className="cooking-mode__optional"> ({strings.optional})</span>
                  ) : null}
                  {ingredient.note !== null ? (
                    <span className="cooking-mode__ingredient-note"> {ingredient.note}</span>
                  ) : null}
                </label>
              </li>
            );
          })}
        </ul>
      </section>
    </main>
  );
}

export default CookingMode;
