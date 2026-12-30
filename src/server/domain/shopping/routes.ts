/**
 * Framework-agnostic request handler for the shopping-list management
 * surface (PRD section 15).
 *
 * Routes (optionally prefixed with `/en` or `/fa`):
 *   GET    /shopping-lists                     JSON list of the user's lists
 *   POST   /shopping-lists                     { title } -> 201
 *   GET    /shopping-lists/:id                 aggregated view (JSON, or HTML with ?format=html)
 *   PATCH  /shopping-lists/:id                 { title?, status? }
 *   DELETE /shopping-lists/:id
 *   POST   /shopping-lists/:id/recipes         { recipeId, servings? }
 *   GET    /shopping-lists/:id/items           raw stored lines
 *   POST   /shopping-lists/:id/items           { name, quantity?, unit?, category? }
 *   PATCH  /shopping-lists/:id/items/:itemId   { purchased: boolean }
 *   DELETE /shopping-lists/:id/items/:itemId
 *   POST   /shopping-lists/:id/clear-purchased
 *
 * Every route requires an authenticated `userId`; anonymous callers get 401
 * `{ error: { code: 'UNAUTHORIZED' } }` before any route is inspected. All
 * data access goes through `ShoppingRepository`, which enforces ownership on
 * every query, so another user's list id yields 404 rather than leaking data.
 */
import type { LocaleCode } from '../../i18n/locale.ts';
import {
  ShoppingError,
  type ShoppingListView,
  type ShoppingRepository,
  type ShoppingListStatus,
} from '../../repositories/shopping.repository.ts';
import { renderShoppingListView } from './render.ts';
import { getShoppingStrings } from './strings.ts';
import {
  MealPlanError,
  generateMealPlanShoppingList,
} from '../meal-plans/index.ts';

export interface ShoppingRequest {
  method?: string;
  path: string;
  userId?: string | null;
  query?: Record<string, string | string[] | undefined> | URLSearchParams;
  body?: unknown;
  headers?: Record<string, string | undefined>;
}

export interface ShoppingResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface ShoppingRouteDeps {
  repo: ShoppingRepository;
}

const JSON_TYPE = 'application/json; charset=utf-8';
const HTML_TYPE = 'text/html; charset=utf-8';

class ShoppingRouteAuthError extends Error {
  readonly code = 'UNAUTHORIZED' as const;
  constructor() {
    super('Authentication is required to access shopping lists.');
    this.name = 'ShoppingRouteAuthError';
  }
}

function requireUser(userId: unknown): string {
  if (typeof userId !== 'string' || userId.trim() === '') {
    throw new ShoppingRouteAuthError();
  }
  return userId;
}

function jsonResponse(
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): ShoppingResponse {
  return {
    status,
    headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store', ...headers },
    body: `${JSON.stringify(payload, null, 2)}\n`,
  };
}

function htmlResponse(html: string): ShoppingResponse {
  return {
    status: 200,
    headers: { 'content-type': HTML_TYPE, 'cache-control': 'no-store' },
    body: html,
  };
}

function errorCodeMessage(
  code: string,
  message: string,
  locale: LocaleCode,
): string {
  const strings = getShoppingStrings(locale);
  if (code === 'UNAUTHORIZED') return strings.unauthorised;
  if (code === 'NOT_FOUND') return strings.notFound;
  if (code === 'METHOD_NOT_ALLOWED') return strings.methodNotAllowed;
  if (code === 'INTERNAL_ERROR') return strings.internalError;
  return message !== '' ? message : strings.invalidRequest;
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  locale: LocaleCode,
  headers: Record<string, string> = {},
): ShoppingResponse {
  return jsonResponse(
    status,
    { error: { code, message: errorCodeMessage(code, message, locale) } },
    headers,
  );
}

function queryValue(
  query: ShoppingRequest['query'],
  key: string,
): string | undefined {
  if (query === undefined || query === null) return undefined;
  if (query instanceof URLSearchParams) return query.get(key) ?? undefined;
  const value = query[key];
  if (Array.isArray(value)) return value[0];
  return value;
}

function parseBody(body: unknown): Record<string, unknown> {
  let value = body;
  if (typeof value === 'string') {
    if (value.trim() === '') return {};
    try {
      value = JSON.parse(value);
    } catch {
      throw new ShoppingError('INVALID_INPUT', 'Request body must be valid JSON.');
    }
  }
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ShoppingError('INVALID_INPUT', 'Request body must be a JSON object.');
  }
  return value as Record<string, unknown>;
}

function safeDecode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

const HTTP_METHOD = 'GET';

function methodNotAllowed(
  allowed: readonly string[],
  locale: LocaleCode,
): ShoppingResponse {
  return errorResponse(
    405,
    'METHOD_NOT_ALLOWED',
    'Method not allowed.',
    locale,
    { allow: allowed.join(', ') },
  );
}

function shoppingErrorResponse(
  error: ShoppingError,
  locale: LocaleCode,
): ShoppingResponse {
  const status =
    error.code === 'LIST_NOT_FOUND' ||
    error.code === 'ITEM_NOT_FOUND' ||
    error.code === 'RECIPE_NOT_FOUND'
      ? 404
      : error.code === 'INVALID_RECIPE'
        ? 422
        : 400;
  const code =
    error.code === 'INVALID_INPUT' || error.code === 'INVALID_RECIPE'
      ? 'INVALID_INPUT'
      : error.code;
  return errorResponse(status, code, error.message, locale);
}

function wantsHtml(request: ShoppingRequest, query: ShoppingRequest['query']): boolean {
  if (queryValue(query, 'format') === 'html') return true;
  if (request.headers !== undefined) {
    const accept = request.headers.accept ?? request.headers.Accept ?? '';
    if (accept.includes('text/html') && !accept.includes('application/json')) {
      return true;
    }
  }
  return false;
}

function withView(repo: ShoppingRepository, userId: string, listId: string) {
  const view = repo.getListView(userId, listId);
  if (view === null) {
    throw new ShoppingError('LIST_NOT_FOUND', 'Shopping list was not found for this user.');
  }
  return view;
}

function renderView(
  view: ShoppingListView,
  locale: LocaleCode,
  query: ShoppingRequest['query'],
): ShoppingResponse {
  const payload = {
    list: view.list,
    items: view.items,
    groups: view.groups,
    totals: view.totals,
  };
  if (queryValue(query, 'format') === 'html') {
    return htmlResponse(renderShoppingListView(view, { locale }));
  }
  return jsonResponse(200, payload);
}

/**
 * Handles one shopping-list request against the given repository. Pure with
 * respect to transport: takes a plain request object and returns
 * `{ status, headers, body }`.
 */
export function handleShoppingRequest(
  request: ShoppingRequest,
  deps: ShoppingRouteDeps,
): ShoppingResponse {
  const rawPath = typeof request.path === 'string' ? request.path : '/';
  const rawQuery = rawPath.includes('?')
    ? rawPath.slice(rawPath.indexOf('?') + 1)
    : '';
  const pathname = rawPath.includes('?')
    ? rawPath.slice(0, rawPath.indexOf('?'))
    : rawPath;
  const query: URLSearchParams | ShoppingRequest['query'] =
    request.query ?? (rawQuery === '' ? undefined : new URLSearchParams(rawQuery));

  let locale: LocaleCode = queryValue(request.query, 'locale') === 'fa' ? 'fa' : 'en';
  const parts = pathname.split('/').filter((part) => part !== '');
  if (parts[0] === 'en' || parts[0] === 'fa') {
    locale = parts.shift() as LocaleCode;
  }

  let userId: string;
  try {
    userId = requireUser(request.userId);
  } catch {
    return errorResponse(401, 'UNAUTHORIZED', 'Authentication is required.', locale);
  }

  const method = (request.method ?? HTTP_METHOD).toUpperCase();
  const decoded: string[] = [];
  for (const part of parts) {
    const value = safeDecode(part);
    if (value === null) {
      return errorResponse(400, 'INVALID_INPUT', 'Path contains an invalid escape.', locale);
    }
    decoded.push(value);
  }

  if (decoded[0] !== 'shopping-lists') {
    return errorResponse(404, 'NOT_FOUND', 'Shopping-list resource not found.', locale);
  }
  const rest = decoded.slice(1);

  try {
    /* ------------------------------ /shopping-lists --------------------- */
    if (rest.length === 0) {
      if (method === 'GET') {
        return jsonResponse(200, { lists: deps.repo.listLists(userId) });
      }
      if (method === 'POST') {
        const body = parseBody(request.body);
        const list = deps.repo.createList(userId, {
          title: body.title as string,
          ...(body.sourceType === undefined
            ? {}
            : { sourceType: body.sourceType as never }),
          ...(body.servingsMultiplier === undefined
            ? {}
            : { servingsMultiplier: body.servingsMultiplier as number }),
        });
        return jsonResponse(201, { list });
      }
      return methodNotAllowed(['GET', 'POST'], locale);
    }

    /* ------------------ /shopping-lists/from-meal-plan ------------------ */
    if (
      rest.length === 1 &&
      rest[0] === 'from-meal-plan' &&
      method === 'POST'
    ) {
      const body = parseBody(request.body);
      const generated = generateMealPlanShoppingList(deps.repo, {
        userId,
        plan: body.plan,
        ...(body.from === undefined ? {} : { from: body.from as string }),
        ...(body.to === undefined ? {} : { to: body.to as string }),
        ...(body.title === undefined ? {} : { title: body.title as string }),
        locale,
      });
      return jsonResponse(201, {
        list: generated.list,
        items: generated.view.items,
        groups: generated.view.groups,
        totals: generated.view.totals,
        range: generated.range,
        recipes: generated.recipes,
        entries: generated.entries,
      });
    }

    const listId = rest[0] as string;

    /* --------------------------- /shopping-lists/:id -------------------- */
    if (rest.length === 1) {
      if (method === 'GET') {
        const view = deps.repo.getListView(userId, listId);
        if (view === null) {
          return errorResponse(404, 'LIST_NOT_FOUND', 'Shopping list not found.', locale);
        }
        if (wantsHtml(request, query)) {
          return htmlResponse(renderShoppingListView(view, { locale }));
        }
        return renderView(view, locale, query);
      }
      if (method === 'PATCH') {
        const body = parseBody(request.body);
        let list = deps.repo.getList(userId, listId);
        if (list === null) {
          return errorResponse(404, 'LIST_NOT_FOUND', 'Shopping list not found.', locale);
        }
        if (body.title !== undefined) {
          list = deps.repo.renameList(userId, listId, body.title as string);
        }
        if (body.status !== undefined) {
          list = deps.repo.setListStatus(
            userId,
            listId,
            body.status as ShoppingListStatus,
          );
        }
        return jsonResponse(200, { list });
      }
      if (method === 'DELETE') {
        const deleted = deps.repo.deleteList(userId, listId);
        if (!deleted) {
          return errorResponse(404, 'LIST_NOT_FOUND', 'Shopping list not found.', locale);
        }
        return jsonResponse(200, { deleted: true });
      }
      return methodNotAllowed(['GET', 'PATCH', 'DELETE'], locale);
    }

    /* ----------------------- /shopping-lists/:id/... -------------------- */
    if (rest.length === 2 && rest[1] === 'recipes') {
      if (method !== 'POST') return methodNotAllowed(['POST'], locale);
      const body = parseBody(request.body);
      const added = deps.repo.addRecipe(
        userId,
        listId,
        body.recipeId as string,
        {
          ...(body.servings === undefined ? {} : { servings: body.servings as number }),
          locale,
        },
      );
      return jsonResponse(201, {
        added,
        view: withView(deps.repo, userId, listId),
      });
    }

    if (rest.length === 2 && rest[1] === 'items') {
      if (method === 'GET') {
        if (deps.repo.getList(userId, listId) === null) {
          return errorResponse(404, 'LIST_NOT_FOUND', 'Shopping list not found.', locale);
        }
        return jsonResponse(200, { items: deps.repo.listItems(userId, listId) });
      }
      if (method === 'POST') {
        const body = parseBody(request.body);
        const item = deps.repo.addManualItem(userId, listId, {
          name: body.name as string,
          ...(body.quantity === undefined ? {} : { quantity: body.quantity as number }),
          ...(body.unit === undefined ? {} : { unit: body.unit as string }),
          ...(body.category === undefined ? {} : { category: body.category as string }),
        });
        return jsonResponse(201, {
          item,
          view: withView(deps.repo, userId, listId),
        });
      }
      return methodNotAllowed(['GET', 'POST'], locale);
    }

    if (rest.length === 2 && rest[1] === 'clear-purchased') {
      if (method !== 'POST') return methodNotAllowed(['POST'], locale);
      const removed = deps.repo.clearPurchased(userId, listId);
      return jsonResponse(200, {
        removed,
        view: withView(deps.repo, userId, listId),
      });
    }

    if (rest.length === 3 && rest[1] === 'items') {
      const itemId = rest[2] as string;
      if (method === 'PATCH') {
        const body = parseBody(request.body);
        if (typeof body.purchased !== 'boolean') {
          return errorResponse(
            400,
            'INVALID_INPUT',
            'purchased must be a boolean.',
            locale,
          );
        }
        const item = deps.repo.setPurchased(userId, listId, itemId, body.purchased);
        return jsonResponse(200, {
          item,
          view: withView(deps.repo, userId, listId),
        });
      }
      if (method === 'DELETE') {
        const removed = deps.repo.removeItem(userId, listId, itemId);
        if (!removed) {
          return errorResponse(404, 'ITEM_NOT_FOUND', 'Shopping list item not found.', locale);
        }
        return jsonResponse(200, {
          removed: true,
          view: withView(deps.repo, userId, listId),
        });
      }
      return methodNotAllowed(['PATCH', 'DELETE'], locale);
    }

    return errorResponse(404, 'NOT_FOUND', 'Shopping-list resource not found.', locale);
  } catch (error) {
    if (error instanceof ShoppingError) {
      return shoppingErrorResponse(error, locale);
    }
    if (error instanceof MealPlanError) {
      return errorResponse(400, 'INVALID_INPUT', error.message, locale);
    }
    return errorResponse(
      500,
      'INTERNAL_ERROR',
      'The shopping-list request could not be completed.',
      locale,
    );
  }
}
