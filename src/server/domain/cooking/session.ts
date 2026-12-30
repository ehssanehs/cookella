/**
 * Pure cooking-session model for the interactive cooking surface
 * (PRD section 8 "Interactive Cooking Mode").
 *
 * The session is a plain JSON-serialisable value and every transition is a
 * pure reducer, so the same model drives the React client component, the
 * server-rendered HTML view and the unit tests. Timers use the exact shape
 * persisted by `OfflineStorageAdapter` (`src/server/pwa/offline-storage.ts`):
 * `running` / `paused` / `done` with a remaining second count.
 *
 * Navigation is always clamped to `[0, totalSteps - 1]`; an empty recipe
 * (zero steps) keeps the index at 0 and reports 0% progress.
 */
import {
  resolveLocaleCode,
  type LocaleCode,
} from '../../i18n/locale.ts';

export type CookingSessionStatus = 'in_progress' | 'completed';
export type CookingTimerStatus = 'running' | 'paused' | 'done';

export interface CookingTimer {
  readonly id: string;
  readonly label: string;
  readonly durationSeconds: number;
  readonly remainingSeconds: number;
  readonly status: CookingTimerStatus;
}

export interface CookingSessionState {
  readonly recipeId: string;
  readonly locale: LocaleCode;
  readonly title: string;
  readonly status: CookingSessionStatus;
  readonly currentStepIndex: number;
  readonly totalSteps: number;
  readonly completedStepIds: readonly string[];
  readonly checkedIngredientIds: readonly string[];
  readonly timers: readonly CookingTimer[];
  readonly servings: number | null;
  readonly startedAt: string;
  readonly updatedAt: string;
}

export interface CreateCookingSessionInput {
  /** Stable recipe identifier (the recipe slug on the public route). */
  readonly recipeId: string;
  readonly locale?: string | null;
  readonly title: string;
  readonly totalSteps: number;
  readonly servings?: number | null;
  readonly now?: Date | string;
}

export interface StartTimerInput {
  readonly id: string;
  readonly label: string;
  readonly durationSeconds: number;
}

export type CookingSessionAction =
  | { readonly type: 'NEXT_STEP'; readonly now?: string }
  | { readonly type: 'PREVIOUS_STEP'; readonly now?: string }
  | { readonly type: 'GO_TO_STEP'; readonly index: number; readonly now?: string }
  | { readonly type: 'TOGGLE_INGREDIENT'; readonly ingredientId: string; readonly now?: string }
  | { readonly type: 'TOGGLE_STEP_COMPLETE'; readonly stepId: string; readonly now?: string }
  | { readonly type: 'SET_SERVINGS'; readonly servings: number | null; readonly now?: string }
  | { readonly type: 'START_TIMER'; readonly timer: StartTimerInput; readonly now?: string }
  | { readonly type: 'PAUSE_TIMER'; readonly timerId: string; readonly now?: string }
  | { readonly type: 'RESUME_TIMER'; readonly timerId: string; readonly now?: string }
  | { readonly type: 'RESET_TIMER'; readonly timerId: string; readonly now?: string }
  | { readonly type: 'TICK_TIMER'; readonly timerId: string; readonly elapsedSeconds?: number; readonly now?: string }
  | { readonly type: 'TICK_TIMERS'; readonly elapsedSeconds?: number; readonly now?: string }
  | { readonly type: 'COMPLETE_SESSION'; readonly now?: string }
  | { readonly type: 'HYDRATE'; readonly state: CookingSessionState };

/** Default timer length when a step carries no duration. */
export const DEFAULT_TIMER_SECONDS = 60;

/** Deterministic timer id for a step (one timer per step). */
export function getStepTimerId(stepId: string): string {
  return `timer-${stepId}`;
}

/** Clamps a step index into `[0, totalSteps - 1]`; 0 for an empty recipe. */
export function clampStepIndex(index: unknown, totalSteps: number): number {
  if (!Number.isFinite(totalSteps) || totalSteps <= 0) return 0;
  const last = Math.floor(totalSteps) - 1;
  if (typeof index !== 'number' || !Number.isFinite(index)) return 0;
  const floored = Math.trunc(index);
  if (floored < 0) return 0;
  if (floored > last) return last;
  return floored;
}

function normalizeTotalSteps(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), 10000);
}

function isoNow(now: Date | string | undefined): string {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now.toISOString();
  if (typeof now === 'string') {
    const parsed = new Date(now);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

/** True when the user can move to a later step. */
export function canGoNext(state: CookingSessionState): boolean {
  return state.currentStepIndex < state.totalSteps - 1;
}

/** True when the user can move to an earlier step. */
export function canGoPrevious(state: CookingSessionState): boolean {
  return state.currentStepIndex > 0;
}

/**
 * Completion percentage for the progress indicator: the position of the
 * current step within the recipe, so the first of four steps is 25% and the
 * last step is 100%. Empty recipes report 0%.
 */
export function getProgressPercent(state: CookingSessionState): number {
  if (state.totalSteps <= 0) return 0;
  const index = clampStepIndex(state.currentStepIndex, state.totalSteps);
  return Math.round(((index + 1) / state.totalSteps) * 100);
}

/** Returns the timer belonging to `stepId`, or null when none was started. */
export function getStepTimer(
  state: CookingSessionState,
  stepId: string,
): CookingTimer | null {
  const id = getStepTimerId(stepId);
  return state.timers.find((timer) => timer.id === id) ?? null;
}

/** Formats a number of seconds as `MM:SS` (minutes may exceed 59). */
export function formatTimerSeconds(totalSeconds: unknown): string {
  const safe =
    typeof totalSeconds === 'number' && Number.isFinite(totalSeconds)
      ? Math.max(0, Math.floor(totalSeconds))
      : 0;
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** Creates the initial session for a recipe at step 0. */
export function createCookingSession(
  input: CreateCookingSessionInput,
): CookingSessionState {
  const recipeId = typeof input.recipeId === 'string' ? input.recipeId.trim() : '';
  if (recipeId === '') {
    throw new TypeError('recipeId must be a non-empty string.');
  }
  const totalSteps = normalizeTotalSteps(input.totalSteps);
  const title =
    typeof input.title === 'string' && input.title.trim() !== ''
      ? input.title.trim()
      : recipeId;
  const timestamp = isoNow(input.now);
  const servings =
    typeof input.servings === 'number' && Number.isFinite(input.servings) && input.servings > 0
      ? input.servings
      : null;
  return Object.freeze({
    recipeId,
    locale: resolveLocaleCode(input.locale),
    title,
    status: 'in_progress' as const,
    currentStepIndex: 0,
    totalSteps,
    completedStepIds: Object.freeze([]),
    checkedIngredientIds: Object.freeze([]),
    timers: Object.freeze([]),
    servings,
    startedAt: timestamp,
    updatedAt: timestamp,
  });
}

function toggleId(list: readonly string[], id: string): readonly string[] {
  const trimmed = typeof id === 'string' ? id.trim() : '';
  if (trimmed === '') return list;
  if (list.includes(trimmed)) return Object.freeze(list.filter((entry) => entry !== trimmed));
  return Object.freeze([...list, trimmed]);
}

function withTimestamp(
  state: CookingSessionState,
  now: string | undefined,
  patch: Partial<Omit<CookingSessionState, 'recipeId' | 'startedAt'>>,
): CookingSessionState {
  return Object.freeze({
    ...state,
    ...patch,
    updatedAt: now ?? state.updatedAt,
  });
}

function tickTimer(timer: CookingTimer, elapsedSeconds: number): CookingTimer {
  if (timer.status !== 'running') return timer;
  const remaining = Math.max(0, timer.remainingSeconds - elapsedSeconds);
  return {
    ...timer,
    remainingSeconds: remaining,
    status: remaining === 0 ? 'done' : 'running',
  };
}

function normalizeElapsed(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 1;
  }
  return Math.max(1, Math.floor(value));
}

function normalizeTimerInput(timer: StartTimerInput): CookingTimer | null {
  if (timer === null || typeof timer !== 'object') return null;
  const id = typeof timer.id === 'string' ? timer.id.trim() : '';
  if (id === '') return null;
  const label = typeof timer.label === 'string' && timer.label.trim() !== ''
    ? timer.label.trim()
    : id;
  const duration = Number.isFinite(timer.durationSeconds)
    ? Math.floor(timer.durationSeconds)
    : 0;
  if (duration <= 0) return null;
  const clamped = Math.min(duration, 86400);
  return {
    id,
    label,
    durationSeconds: clamped,
    remainingSeconds: clamped,
    status: 'running',
  };
}

/**
 * Applies one action to a cooking session. Unknown or out-of-range input is
 * ignored (clamped) rather than throwing, so stale UI events and tampered
 * persisted state can never move the session outside its recipe.
 */
export function cookingSessionReducer(
  state: CookingSessionState,
  action: CookingSessionAction,
): CookingSessionState {
  switch (action.type) {
    case 'HYDRATE':
      return action.state;

    case 'NEXT_STEP': {
      if (state.totalSteps <= 0) return state;
      const next = clampStepIndex(state.currentStepIndex + 1, state.totalSteps);
      if (next === state.currentStepIndex) return state;
      return withTimestamp(state, action.now, { currentStepIndex: next });
    }

    case 'PREVIOUS_STEP': {
      if (state.totalSteps <= 0) return state;
      const next = clampStepIndex(state.currentStepIndex - 1, state.totalSteps);
      if (next === state.currentStepIndex) return state;
      return withTimestamp(state, action.now, {
        currentStepIndex: next,
        status: 'in_progress',
      });
    }

    case 'GO_TO_STEP': {
      const next = clampStepIndex(action.index, state.totalSteps);
      if (next === state.currentStepIndex) return state;
      return withTimestamp(state, action.now, {
        currentStepIndex: next,
        status: 'in_progress',
      });
    }

    case 'TOGGLE_INGREDIENT': {
      const checkedIngredientIds = toggleId(state.checkedIngredientIds, action.ingredientId);
      if (checkedIngredientIds === state.checkedIngredientIds) return state;
      return withTimestamp(state, action.now, { checkedIngredientIds });
    }

    case 'TOGGLE_STEP_COMPLETE': {
      const completedStepIds = toggleId(state.completedStepIds, action.stepId);
      if (completedStepIds === state.completedStepIds) return state;
      return withTimestamp(state, action.now, { completedStepIds });
    }

    case 'SET_SERVINGS': {
      const servings =
        typeof action.servings === 'number' &&
        Number.isFinite(action.servings) &&
        action.servings > 0
          ? action.servings
          : null;
      return withTimestamp(state, action.now, { servings });
    }

    case 'START_TIMER': {
      const timer = normalizeTimerInput(action.timer);
      if (timer === null) return state;
      const existing = state.timers.find((entry) => entry.id === timer.id);
      if (existing !== undefined && existing.status === 'running') return state;
      const timers = existing === undefined
        ? [...state.timers, timer]
        : state.timers.map((entry) => (entry.id === timer.id ? timer : entry));
      return withTimestamp(state, action.now, { timers: Object.freeze(timers) });
    }

    case 'PAUSE_TIMER': {
      let changed = false;
      const timers = state.timers.map((timer) => {
        if (timer.id !== action.timerId || timer.status !== 'running') return timer;
        changed = true;
        return { ...timer, status: 'paused' as const };
      });
      if (!changed) return state;
      return withTimestamp(state, action.now, { timers: Object.freeze(timers) });
    }

    case 'RESUME_TIMER': {
      let changed = false;
      const timers = state.timers.map((timer) => {
        if (timer.id !== action.timerId || timer.status !== 'paused') return timer;
        changed = true;
        return { ...timer, status: 'running' as const };
      });
      if (!changed) return state;
      return withTimestamp(state, action.now, { timers: Object.freeze(timers) });
    }

    case 'RESET_TIMER': {
      let changed = false;
      const timers = state.timers.map((timer) => {
        if (timer.id !== action.timerId) return timer;
        changed = true;
        return {
          ...timer,
          remainingSeconds: timer.durationSeconds,
          status: 'paused' as const,
        };
      });
      if (!changed) return state;
      return withTimestamp(state, action.now, { timers: Object.freeze(timers) });
    }

    case 'TICK_TIMER': {
      const elapsed = normalizeElapsed(action.elapsedSeconds);
      let changed = false;
      const timers = state.timers.map((timer) => {
        if (timer.id !== action.timerId) return timer;
        const next = tickTimer(timer, elapsed);
        if (next !== timer) changed = true;
        return next;
      });
      if (!changed) return state;
      return withTimestamp(state, action.now, { timers: Object.freeze(timers) });
    }

    case 'TICK_TIMERS': {
      const elapsed = normalizeElapsed(action.elapsedSeconds);
      let changed = false;
      const timers = state.timers.map((timer) => {
        const next = tickTimer(timer, elapsed);
        if (next !== timer) changed = true;
        return next;
      });
      if (!changed) return state;
      return withTimestamp(state, action.now, { timers: Object.freeze(timers) });
    }

    case 'COMPLETE_SESSION': {
      if (state.status === 'completed') return state;
      return withTimestamp(state, action.now, { status: 'completed' });
    }

    default:
      return state;
  }
}

/** Minimal shape accepted when restoring a persisted session record. */
export interface RestoredCookingSessionRecord {
  readonly recipeId: string;
  readonly locale: string;
  readonly title: string;
  readonly status: CookingSessionStatus;
  readonly currentStepIndex: number;
  readonly totalSteps: number;
  readonly completedStepIds: readonly string[];
  readonly checkedIngredientIds: readonly string[];
  readonly timers: readonly CookingTimer[];
  readonly servings: number | null;
  readonly startedAt: string;
  readonly updatedAt: string;
}

export interface RestoreCookingSessionOptions {
  /** Current recipe step count; defaults to the persisted count. */
  readonly totalSteps?: number;
  /** Current localized recipe title; defaults to the persisted title. */
  readonly title?: string;
  /** Current route locale; defaults to the persisted locale. */
  readonly locale?: string | null;
  /** Current ingredient ids, used to drop stale checklist entries. */
  readonly ingredientIds?: readonly string[];
  /** Current step ids, used to drop stale timers. */
  readonly stepIds?: readonly string[];
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || value === '' || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return Object.freeze(result);
}

function restoreTimer(timer: CookingTimer): CookingTimer | null {
  if (timer === null || typeof timer !== 'object') return null;
  const duration = Number.isFinite(timer.durationSeconds)
    ? Math.floor(timer.durationSeconds)
    : 0;
  if (duration <= 0) return null;
  const remainingRaw = Number.isFinite(timer.remainingSeconds)
    ? Math.floor(timer.remainingSeconds)
    : duration;
  const remaining = Math.min(Math.max(remainingRaw, 0), duration);
  let status: CookingTimerStatus = timer.status;
  if (status === 'done' || remaining === 0) status = 'done';
  else if (status !== 'paused') status = 'running';
  return {
    id: timer.id,
    label: typeof timer.label === 'string' && timer.label !== '' ? timer.label : timer.id,
    durationSeconds: duration,
    remainingSeconds: status === 'done' ? 0 : remaining,
    status,
  };
}

/**
 * Reconciles a persisted session with the recipe currently on screen.
 * Step and timer indexes are clamped, stale checklist/timer entries are
 * dropped, and the current locale/title are applied. Returns a frozen state.
 */
export function restoreCookingSession(
  record: RestoredCookingSessionRecord,
  options: RestoreCookingSessionOptions = {},
): CookingSessionState {
  const totalSteps = normalizeTotalSteps(
    options.totalSteps === undefined ? record.totalSteps : options.totalSteps,
  );
  const currentStepIndex = clampStepIndex(record.currentStepIndex, totalSteps);
  const ingredientIds = options.ingredientIds === undefined
    ? null
    : new Set(options.ingredientIds);
  const checkedIngredientIds = uniqueStrings(record.checkedIngredientIds).filter(
    (id) => ingredientIds === null || ingredientIds.has(id),
  );
  const stepIds = options.stepIds === undefined ? null : new Set(options.stepIds);
  const timers: CookingTimer[] = [];
  for (const raw of record.timers) {
    const timer = restoreTimer(raw);
    if (timer === null) continue;
    if (stepIds !== null) {
      const matching = [...stepIds].some((stepId) => getStepTimerId(stepId) === timer.id);
      if (!matching) continue;
    }
    timers.push(timer);
  }
  const servings =
    typeof record.servings === 'number' &&
    Number.isFinite(record.servings) &&
    record.servings > 0
      ? record.servings
      : null;
  return Object.freeze({
    recipeId: record.recipeId,
    locale: resolveLocaleCode(options.locale ?? record.locale),
    title:
      typeof options.title === 'string' && options.title.trim() !== ''
        ? options.title.trim()
        : record.title,
    status: record.status === 'completed' ? 'completed' : 'in_progress',
    currentStepIndex,
    totalSteps,
    completedStepIds: uniqueStrings(record.completedStepIds).filter(
      (id) => stepIds === null || stepIds.has(id),
    ),
    checkedIngredientIds: Object.freeze(checkedIngredientIds),
    timers: Object.freeze(timers),
    servings,
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
  });
}
