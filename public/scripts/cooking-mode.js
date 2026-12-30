/*
 * Cookella cooking-mode browser helper.
 *
 * Persists in-progress cooking sessions in localStorage using the same keys
 * and schema as the server-side OfflineStorageAdapter, and asks the service
 * worker to runtime-cache a saved recipe page (and its cooking-mode assets)
 * so it remains available offline.
 *
 * Plain browser script: no imports, no network calls of its own, no external
 * hostnames.
 */
(function (global) {
  'use strict';

  var PREFIX = 'cookella.offline.v1';
  var SESSION_INDEX_KEY = PREFIX + '.cooking-session-index';
  var SESSION_PREFIX = PREFIX + '.cooking-session.';
  var SCHEMA_VERSION = 1;

  function sessionKey(recipeId) {
    return SESSION_PREFIX + encodeURIComponent(String(recipeId));
  }

  function getStorage() {
    try {
      return global.localStorage || null;
    } catch (error) {
      return null;
    }
  }

  function readJson(storage, key) {
    try {
      var raw = storage.getItem(key);
      if (raw === null) return null;
      return JSON.parse(raw);
    } catch (error) {
      return null;
    }
  }

  function readIndex(storage) {
    var value = readJson(storage, SESSION_INDEX_KEY);
    if (!Array.isArray(value)) return [];
    var result = [];
    for (var i = 0; i < value.length; i += 1) {
      if (typeof value[i] === 'string' && value[i] !== '' && result.indexOf(value[i]) === -1) {
        result.push(value[i]);
      }
    }
    return result;
  }

  function writeIndex(storage, ids) {
    storage.setItem(SESSION_INDEX_KEY, JSON.stringify(ids));
  }

  function loadSession(recipeId) {
    var storage = getStorage();
    if (!storage || typeof recipeId !== 'string' || recipeId === '') return null;
    var value = readJson(storage, sessionKey(recipeId));
    if (!value || typeof value !== 'object' || value.schemaVersion !== SCHEMA_VERSION) {
      return null;
    }
    return value;
  }

  function saveSession(input) {
    var storage = getStorage();
    if (!storage) return null;
    if (!input || typeof input !== 'object') return null;
    var recipeId = String(input.recipeId || '').trim();
    if (recipeId === '') return null;

    var existing = loadSession(recipeId);
    var now = new Date().toISOString();
    var session = {
      schemaVersion: SCHEMA_VERSION,
      recipeId: recipeId,
      locale: input.locale || (existing && existing.locale) || 'en',
      title: input.title || (existing && existing.title) || '',
      status: input.status || (existing && existing.status) || 'in_progress',
      currentStepIndex:
        typeof input.currentStepIndex === 'number'
          ? input.currentStepIndex
          : existing
            ? existing.currentStepIndex
            : 0,
      totalSteps:
        typeof input.totalSteps === 'number'
          ? input.totalSteps
          : existing
            ? existing.totalSteps
            : 0,
      completedStepIds:
        Array.isArray(input.completedStepIds)
          ? input.completedStepIds.slice()
          : existing
            ? existing.completedStepIds.slice()
            : [],
      checkedIngredientIds:
        Array.isArray(input.checkedIngredientIds)
          ? input.checkedIngredientIds.slice()
          : existing
            ? existing.checkedIngredientIds.slice()
            : [],
      timers:
        Array.isArray(input.timers)
          ? input.timers.slice()
          : existing
            ? existing.timers.slice()
            : [],
      servings:
        input.servings === undefined
          ? existing
            ? existing.servings
            : null
          : input.servings,
      startedAt: (existing && existing.startedAt) || input.startedAt || now,
      updatedAt: now,
    };

    try {
      storage.setItem(sessionKey(recipeId), JSON.stringify(session));
      var index = readIndex(storage);
      if (index.indexOf(recipeId) === -1) {
        index.push(recipeId);
        writeIndex(storage, index);
      }
    } catch (error) {
      return null;
    }
    return session;
  }

  function patchSession(recipeId, patch) {
    var existing = loadSession(recipeId);
    if (!existing) return null;
    var next = {};
    for (var key in existing) {
      if (Object.prototype.hasOwnProperty.call(existing, key)) next[key] = existing[key];
    }
    if (patch && typeof patch === 'object') {
      for (var patchKey in patch) {
        if (Object.prototype.hasOwnProperty.call(patch, patchKey)) next[patchKey] = patch[patchKey];
      }
    }
    next.recipeId = existing.recipeId;
    return saveSession(next);
  }

  function clearSession(recipeId) {
    var storage = getStorage();
    if (!storage || typeof recipeId !== 'string' || recipeId === '') return false;
    try {
      var existed = loadSession(recipeId) !== null;
      storage.removeItem(sessionKey(recipeId));
      var index = readIndex(storage);
      var next = index.filter(function (entry) { return entry !== recipeId; });
      if (next.length !== index.length) writeIndex(storage, next);
      return existed;
    } catch (error) {
      return false;
    }
  }

  function requestOfflineCache(urls) {
    var list = Array.isArray(urls) ? urls : [urls];
    var safe = list.filter(function (value) {
      return (
        typeof value === 'string' &&
        value.charAt(0) === '/' &&
        value.charAt(1) !== '/' &&
        value.indexOf('://') === -1 &&
        value.indexOf('\\') === -1
      );
    });
    if (safe.length === 0) return false;
    var container = global.navigator && global.navigator.serviceWorker;
    var controller = container && container.controller;
    if (!controller) return false;
    controller.postMessage({ type: 'CACHE_URLS', urls: safe });
    return true;
  }

  function removeOfflineCache(urls) {
    var list = Array.isArray(urls) ? urls : [urls];
    var container = global.navigator && global.navigator.serviceWorker;
    var controller = container && container.controller;
    if (!controller) return false;
    controller.postMessage({ type: 'REMOVE_CACHED_URLS', urls: list });
    return true;
  }

  global.CookellaCookingMode = {
    SCHEMA_VERSION: SCHEMA_VERSION,
    sessionKey: sessionKey,
    loadSession: loadSession,
    saveSession: saveSession,
    patchSession: patchSession,
    clearSession: clearSession,
    requestOfflineCache: requestOfflineCache,
    removeOfflineCache: removeOfflineCache,
  };
})(typeof window !== 'undefined' ? window : globalThis);
