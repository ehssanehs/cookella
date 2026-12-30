/**
 * LocalStorage persistence for the interactive cooking session.
 *
 * This module is the bridge between the pure `CookingSessionState` model and
 * the versioned `OfflineStorageAdapter` (`src/server/pwa/offline-storage.ts`).
 * It deliberately depends only on a `StorageLike` object, so the same code:
 *   - runs in the browser with `window.localStorage`,
 *   - is covered by tests with `createMemoryStorage()` as the storage double,
 *   - survives a reload because a new adapter reading the same storage
 *     returns the exact step, checklist and timer state.
 */
import {
  createOfflineStorage,
  OfflineStorageError,
  type CookingTimer as StoredCookingTimer,
  type OfflineCookingSession,
  type OfflineStorageAdapter,
  type OfflineStorageOptions,
  type StorageLike,
} from '../../pwa/offline-storage.ts';
import {
  restoreCookingSession,
  type CookingSessionState,
  type CookingTimer,
  type RestoreCookingSessionOptions,
} from './session.ts';

/** The persistence contract used by the client component and tests. */
export interface CookingSessionStore {
  /** Reads the persisted session for `recipeId`, or `null`. Never throws on corrupt data. */
  load(recipeId: string, options?: RestoreCookingSessionOptions): CookingSessionState | null;
  /** Writes the full session; returns the stored record. Throws typed storage errors. */
  save(state: CookingSessionState): OfflineCookingSession;
  /** Removes the persisted session; returns true when one existed. */
  clear(recipeId: string): boolean;
}

function toStoredTimer(timer: CookingTimer): StoredCookingTimer {
  return {
    id: timer.id,
    label: timer.label,
    durationSeconds: timer.durationSeconds,
    remainingSeconds: timer.remainingSeconds,
    status: timer.status,
  };
}

/**
 * Creates a session store over any `localStorage`-compatible object.
 * Construction performs no I/O; invalid storage throws `OfflineStorageError`.
 */
export function createCookingSessionStore(
  storage: StorageLike,
  options: OfflineStorageOptions = {},
): CookingSessionStore {
  const adapter: OfflineStorageAdapter = createOfflineStorage(storage, options);
  return {
    load(recipeId, restoreOptions = {}) {
      let stored: OfflineCookingSession | null = null;
      try {
        stored = adapter.getCookingSession(recipeId);
      } catch (error) {
        if (error instanceof OfflineStorageError) return null;
        throw error;
      }
      if (stored === null) return null;
      return restoreCookingSession(stored, restoreOptions);
    },
    save(state) {
      return adapter.saveCookingSession({
        recipeId: state.recipeId,
        title: state.title,
        locale: state.locale,
        status: state.status,
        currentStepIndex: state.currentStepIndex,
        totalSteps: state.totalSteps,
        completedStepIds: [...state.completedStepIds],
        checkedIngredientIds: [...state.checkedIngredientIds],
        timers: state.timers.map(toStoredTimer),
        servings: state.servings,
        startedAt: state.startedAt,
      });
    },
    clear(recipeId) {
      try {
        return adapter.removeCookingSession(recipeId);
      } catch (error) {
        if (error instanceof OfflineStorageError) return false;
        throw error;
      }
    },
  };
}
