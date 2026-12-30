/**
 * Framework-agnostic request handler for the authenticated cookbook area.
 *
 * Routes (optionally prefixed with `/en` or `/fa`):
 *   GET    /cookbook                         overview (sorted favourites, collections, notes, history, AI)
 *   GET    /cookbook/favorites?sort=         favourites sorted by recently_added | alphabetical | rating
 *   POST   /cookbook/favorites               { recipeId }
 *   DELETE /cookbook/favorites/:recipeId
 *   GET    /cookbook/collections             collections with ordered items
 *   POST   /cookbook/collections             { name, description?, visibility? }
 *   PATCH  /cookbook/collections/:id         { name?, description?, visibility? }
 *   DELETE /cookbook/collections/:id
 *   POST   /cookbook/collections/:id/items   { recipeId, position? }
 *   DELETE /cookbook/collections/:id/items/:recipeId
 *   PUT    /cookbook/collections/:id/order   { recipeIds: [...] }
 *   GET    /cookbook/notes                   private notes (owner only)
 *   PUT    /cookbook/notes/:recipeId         { body }
 *   DELETE /cookbook/notes/:recipeId
 *   GET    /cookbook/history                 cooking history
 *   POST   /cookbook/history                 { recipeId, personalRating?, servings?, notes?, cookedAt? }
 *   DELETE /cookbook/history/:entryId
 *   GET    /cookbook/saved-ai                saved AI recipes
 *   POST   /cookbook/saved-ai                { generationJobId, title, recipeId?, locale?, snapshot }
 *   DELETE /cookbook/saved-ai/:id
 *   GET    /cookbook/export?format=json|markdown
 *   GET    /cookbook/print                   printable HTML (no controls, no external assets)
 *
 * Every route — including unknown cookbook sub-paths — requires an
 * authenticated `userId`. Without one the handler returns 401 with
 * `{ error: { code: 'UNAUTHORIZED', ... } }` before inspecting the route.
 *
 * The handler is pure with respect to transport: it takes a plain request
 * object and returns `{ status, headers, body }`. A Next.js route file can
 * wrap it by resolving the session cookie to a user id.
 */
import type { CookbookRepository } from '../../repositories/cookbook.repository.ts';
import { CookbookError } from '../../repositories/cookbook.repository.ts';
import type { LocaleCode } from '../../i18n/locale.ts';
import {
  CookbookAuthError,
  UNAUTHORIZED_CODE,
  requireCookbookUser,
} from './auth.ts';
import type { RecipeCatalog } from './catalog.ts';
import { EMPTY_RECIPE_CATALOG } from './catalog.ts';
import {
  buildCookbookExport,
  exportContentType,
  exportFileExtension,
  parseExportFormat,
  renderCookbookExport,
} from './export.ts';
import { renderCookbookPrintView } from './print.ts';
import { COOKBOOK_SORT_OPTIONS, parseCookbookSort } from './sorting.ts';
import { getCookbookStrings } from './strings.ts';
import { CookbookService } from './surface.ts';

export interface CookbookRequest {
  method?: string;
  path: string;
  /** Authenticated user id resolved from the session, or null/undefined. */
  userId?: string | null;
  query?: Record<string, string | string[] | undefined> | URLSearchParams;
  body?: unknown;
}

export interface CookbookResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface CookbookRouteDeps {
  repo: CookbookRepository;
  catalog?: RecipeCatalog;
  /** Clock used for the export payload timestamp (injectable in tests). */
  now?: () => Date;
}

const JSON_TYPE = 'application/json; charset=utf-8';
const HTML_TYPE = 'text/html; charset=utf-8';

function jsonResponse(
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): CookbookResponse {
  return {
    status,
    headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store', ...headers },
    body: `${JSON.stringify(payload, null, 2)}\n`,
  };
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  locale: LocaleCode,
  headers: Record<string, string> = {},
): CookbookResponse {
  const strings = getCookbookStrings(locale);
  const text =
    code === 'UNAUTHORIZED'
      ? strings.unauthorised
      : code === 'NOT_FOUND'
        ? strings.notFound
        : code === 'METHOD_NOT_ALLOWED'
          ? strings.methodNotAllowed
          : code === 'INTERNAL_ERROR'
            ? strings.internalError
            : message !== ''
              ? message
              : strings.invalidRequest;
  return jsonResponse(status, { error: { code, message: text } }, headers);
}

function safeDecode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function queryValue(
  query: CookbookRequest['query'],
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
    try {
      value = JSON.parse(value);
    } catch {
      throw new CookbookError('INVALID_INPUT', 'Request body must be valid JSON.');
    }
  }
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new CookbookError('INVALID_INPUT', 'Request body must be a JSON object.');
  }
  return value as Record<string, unknown>;
}

function stringField(
  body: Record<string, unknown>,
  key: string,
  required: boolean,
): string {
  const value = body[key];
  if (value === undefined || value === null) {
    if (required) {
      throw new CookbookError('INVALID_INPUT', `${key} is required.`);
    }
    return '';
  }
  if (typeof value !== 'string') {
    throw new CookbookError('INVALID_INPUT', `${key} must be a string.`);
  }
  return value;
}

interface ParsedPath {
  locale: LocaleCode;
  segments: string[];
}

/**
 * Splits a request path into an optional locale prefix and the segments that
 * follow `/cookbook`. Returns null when the path is malformed or is not a
 * cookbook route.
 */
export function parseCookbookPath(rawPath: string): ParsedPath | null {
  if (typeof rawPath !== 'string') return null;
  const pathname = rawPath.split('?')[0]?.split('#')[0] ?? '';
  if (!pathname.startsWith('/')) return null;
  const rawSegments = pathname.split('/').filter((part) => part !== '');
  const decoded: string[] = [];
  for (const raw of rawSegments) {
    const segment = safeDecode(raw);
    if (segment === null) return null;
    decoded.push(segment);
  }
  let locale: LocaleCode = 'en';
  let rest = decoded;
  if (rest[0] === 'en' || rest[0] === 'fa') {
    locale = rest[0];
    rest = rest.slice(1);
  }
  if (rest[0] !== 'cookbook') return null;
  return { locale, segments: rest.slice(1) };
}

/**
 * Handles one cookbook request. Never throws for client errors: invalid input,
 * missing collections, unknown methods and unauthenticated access are mapped
 * to typed JSON error responses.
 */
export function handleCookbookRequest(
  request: CookbookRequest,
  deps: CookbookRouteDeps,
): CookbookResponse {
  if (request === null || typeof request !== 'object' || typeof request.path !== 'string') {
    return errorResponse(400, 'INVALID_INPUT', 'Request is invalid.', 'en');
  }
  const parsed = parseCookbookPath(request.path);
  const locale: LocaleCode = parsed === null ? 'en' : parsed.locale;
  const method = (request.method ?? 'GET').toUpperCase();
  // Query parameters may arrive pre-parsed or inline in the path.
  const query: CookbookRequest['query'] =
    request.query !== undefined
      ? request.query
      : new URLSearchParams(
          request.path.includes('?') ? request.path.slice(request.path.indexOf('?') + 1).split('#')[0] : '',
        );

  if (parsed === null) {
    return errorResponse(404, 'NOT_FOUND', '', locale);
  }

  // Authorization is checked before routing: anonymous callers learn nothing
  // about which cookbook resources exist.
  let userId: string;
  try {
    userId = requireCookbookUser(request.userId);
  } catch (error) {
    if (error instanceof CookbookAuthError) {
      return errorResponse(
        401,
        UNAUTHORIZED_CODE,
        '',
        locale,
        { 'www-authenticate': 'Cookie realm="cookbook"' },
      );
    }
    throw error;
  }

  const service = new CookbookService(deps.repo, deps.catalog ?? EMPTY_RECIPE_CATALOG);
  const segments = parsed.segments;
  const head = segments[0];

  try {
    /* ------------------------------ overview ---------------------------- */
    if (head === undefined) {
      if (method !== 'GET') {
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'GET' });
      }
      const sort = parseCookbookSort(queryValue(query, 'sort'));
      return jsonResponse(200, service.overview(userId, { locale, sort }));
    }

    /* ----------------------------- favourites --------------------------- */
    if (head === 'favorites') {
      if (segments.length === 1) {
        if (method === 'GET') {
          if (
            queryValue(query, 'sort') !== undefined &&
            !(COOKBOOK_SORT_OPTIONS as readonly string[]).includes(
              String(queryValue(query, 'sort')),
            ) &&
            !['title', 'name', 'a-z', 'recent', 'newest', 'added', 'top', 'highest_rated'].includes(
              String(queryValue(query, 'sort')),
            )
          ) {
            return errorResponse(400, 'INVALID_SORT', 'sort must be one of recently_added, alphabetical, rating.', locale);
          }
          const sort = parseCookbookSort(queryValue(query, 'sort'));
          return jsonResponse(200, {
            sort,
            favorites: service.favorites(userId, { locale, sort }),
          });
        }
        if (method === 'POST') {
          const body = parseBody(request.body);
          const recipeId = stringField(body, 'recipeId', true);
          service.addFavorite(userId, recipeId);
          return jsonResponse(201, {
            favorite: deps.repo.getFavorite(userId, recipeId),
          });
        }
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'GET, POST' });
      }
      if (segments.length === 2) {
        const recipeId = segments[1] as string;
        if (method === 'DELETE') {
          return jsonResponse(200, { recipeId, removed: service.removeFavorite(userId, recipeId) });
        }
        if (method === 'GET') {
          return jsonResponse(200, {
            favorite: deps.repo.getFavorite(userId, recipeId),
          });
        }
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'GET, DELETE' });
      }
      return errorResponse(404, 'NOT_FOUND', '', locale);
    }

    /* ---------------------------- collections --------------------------- */
    if (head === 'collections') {
      if (segments.length === 1) {
        if (method === 'GET') {
          return jsonResponse(200, { collections: service.collections(userId, { locale }) });
        }
        if (method === 'POST') {
          const body = parseBody(request.body);
          const input: { name: string; description?: string | null; visibility?: 'private' | 'shared' } = {
            name: stringField(body, 'name', true),
          };
          if (body.description !== undefined) {
            if (body.description !== null && typeof body.description !== 'string') {
              throw new CookbookError('INVALID_INPUT', 'description must be a string.');
            }
            input.description = body.description as string | null;
          }
          if (body.visibility !== undefined) {
            if (body.visibility !== 'private' && body.visibility !== 'shared') {
              throw new CookbookError('INVALID_INPUT', "visibility must be 'private' or 'shared'.");
            }
            input.visibility = body.visibility;
          }
          const collection = service.createCollection(userId, input);
          return jsonResponse(201, { collection });
        }
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'GET, POST' });
      }

      const collectionId = segments[1] as string;
      if (segments.length === 2) {
        if (method === 'GET') {
          const document = service.exportDocument(userId, { locale });
          const detail = document.collections.find(
            (candidate) => candidate.id === collectionId,
          );
          if (detail === undefined) return errorResponse(404, 'NOT_FOUND', '', locale);
          return jsonResponse(200, { collection: detail });
        }
        if (method === 'PATCH' || method === 'PUT') {
          const body = parseBody(request.body);
          const patch: { name?: string; description?: string | null; visibility?: 'private' | 'shared' } = {};
          if (body.name !== undefined) patch.name = stringField(body, 'name', true);
          if (body.description !== undefined) {
            if (body.description !== null && typeof body.description !== 'string') {
              throw new CookbookError('INVALID_INPUT', 'description must be a string.');
            }
            patch.description = body.description as string | null;
          }
          if (body.visibility !== undefined) {
            if (body.visibility !== 'private' && body.visibility !== 'shared') {
              throw new CookbookError('INVALID_INPUT', "visibility must be 'private' or 'shared'.");
            }
            patch.visibility = body.visibility;
          }
          const collection = service.updateCollection(userId, collectionId, patch);
          return jsonResponse(200, { collection });
        }
        if (method === 'DELETE') {
          const removed = service.deleteCollection(userId, collectionId);
          if (!removed) return errorResponse(404, 'NOT_FOUND', '', locale);
          return jsonResponse(200, { collectionId, removed: true });
        }
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, {
          allow: 'GET, PATCH, DELETE',
        });
      }

      if (segments[2] === 'items') {
        if (segments.length === 3) {
          if (method !== 'POST') {
            return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'POST' });
          }
          const body = parseBody(request.body);
          const recipeId = stringField(body, 'recipeId', true);
          let position: number | undefined;
          if (body.position !== undefined && body.position !== null) {
            if (typeof body.position !== 'number') {
              throw new CookbookError('INVALID_INPUT', 'position must be a number.');
            }
            position = body.position;
          }
          const item = service.addRecipeToCollection(userId, collectionId, recipeId, position);
          return jsonResponse(201, { item });
        }
        if (segments.length === 4) {
          const recipeId = segments[3] as string;
          if (method !== 'DELETE') {
            return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'DELETE' });
          }
          const removed = service.removeRecipeFromCollection(userId, collectionId, recipeId);
          return jsonResponse(200, { collectionId, recipeId, removed });
        }
        return errorResponse(404, 'NOT_FOUND', '', locale);
      }

      if (segments[2] === 'order') {
        if (segments.length !== 3) return errorResponse(404, 'NOT_FOUND', '', locale);
        if (method !== 'PUT') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'PUT' });
        }
        const body = parseBody(request.body);
        const recipeIds = body.recipeIds;
        if (!Array.isArray(recipeIds)) {
          throw new CookbookError('INVALID_REORDER', 'recipeIds must be an array.');
        }
        const items = service.reorderCollection(
          userId,
          collectionId,
          recipeIds as readonly string[],
        );
        return jsonResponse(200, { items });
      }

      return errorResponse(404, 'NOT_FOUND', '', locale);
    }

    /* -------------------------------- notes ----------------------------- */
    if (head === 'notes') {
      if (segments.length === 1) {
        if (method !== 'GET') {
          return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'GET' });
        }
        return jsonResponse(200, { notes: service.notes(userId) });
      }
      if (segments.length === 2) {
        const recipeId = segments[1] as string;
        if (method === 'GET') {
          return jsonResponse(200, { note: deps.repo.getNote(userId, recipeId) });
        }
        if (method === 'PUT' || method === 'POST') {
          const body = parseBody(request.body);
          const note = service.setNote(userId, recipeId, stringField(body, 'body', true));
          return jsonResponse(200, { note });
        }
        if (method === 'DELETE') {
          return jsonResponse(200, { recipeId, removed: service.deleteNote(userId, recipeId) });
        }
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, {
          allow: 'GET, PUT, DELETE',
        });
      }
      return errorResponse(404, 'NOT_FOUND', '', locale);
    }

    /* ------------------------------ history ----------------------------- */
    if (head === 'history') {
      if (segments.length === 1) {
        if (method === 'GET') {
          return jsonResponse(200, { history: service.history(userId) });
        }
        if (method === 'POST') {
          const body = parseBody(request.body);
          const recipeId = stringField(body, 'recipeId', true);
          const input: {
            personalRating?: number | null;
            servings?: number | null;
            notes?: string | null;
            cookedAt?: string;
          } = {};
          if (body.personalRating !== undefined) {
            if (body.personalRating !== null && typeof body.personalRating !== 'number') {
              throw new CookbookError('INVALID_RATING', 'personalRating must be an integer between 1 and 5.');
            }
            input.personalRating = body.personalRating as number | null;
          }
          if (body.servings !== undefined) {
            if (body.servings !== null && typeof body.servings !== 'number') {
              throw new CookbookError('INVALID_INPUT', 'servings must be a positive number.');
            }
            input.servings = body.servings as number | null;
          }
          if (body.notes !== undefined) {
            if (body.notes !== null && typeof body.notes !== 'string') {
              throw new CookbookError('INVALID_INPUT', 'notes must be a string.');
            }
            input.notes = body.notes as string | null;
          }
          if (body.cookedAt !== undefined && body.cookedAt !== null) {
            if (typeof body.cookedAt !== 'string') {
              throw new CookbookError('INVALID_INPUT', 'cookedAt must be an ISO date string.');
            }
            input.cookedAt = body.cookedAt;
          }
          const entry = service.markCooked(userId, recipeId, input);
          return jsonResponse(201, { entry });
        }
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'GET, POST' });
      }
      if (segments.length === 2) {
        const entryId = segments[1] as string;
        if (method === 'DELETE') {
          return jsonResponse(200, { entryId, removed: service.deleteHistoryEntry(userId, entryId) });
        }
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'DELETE' });
      }
      return errorResponse(404, 'NOT_FOUND', '', locale);
    }

    /* ----------------------------- saved AI ----------------------------- */
    if (head === 'saved-ai' || head === 'ai-recipes') {
      if (segments.length === 1) {
        if (method === 'GET') {
          return jsonResponse(200, { savedAiRecipes: service.overview(userId, { locale }).savedAiRecipes });
        }
        if (method === 'POST') {
          const body = parseBody(request.body);
          const saved = service.saveAiRecipe(userId, {
            generationJobId: stringField(body, 'generationJobId', true),
            title: stringField(body, 'title', true),
            recipeId:
              body.recipeId === undefined || body.recipeId === null
                ? null
                : stringField(body, 'recipeId', true),
            locale: body.locale === undefined || body.locale === null ? null : stringField(body, 'locale', false),
            snapshot: body.snapshot === undefined ? null : body.snapshot,
          });
          return jsonResponse(201, { savedAiRecipe: saved });
        }
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'GET, POST' });
      }
      if (segments.length === 2) {
        const savedId = segments[1] as string;
        if (method === 'DELETE') {
          return jsonResponse(200, { id: savedId, removed: service.deleteSavedAiRecipe(userId, savedId) });
        }
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'DELETE' });
      }
      return errorResponse(404, 'NOT_FOUND', '', locale);
    }

    /* ------------------------------- export ----------------------------- */
    if (head === 'export') {
      if (segments.length !== 1) return errorResponse(404, 'NOT_FOUND', '', locale);
      if (method !== 'GET') {
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'GET' });
      }
      const rawFormat = queryValue(query, 'format');
      const format = rawFormat === undefined ? 'json' : parseExportFormat(rawFormat);
      if (format === null) {
        return errorResponse(
          400,
          'INVALID_FORMAT',
          'format must be either json or markdown.',
          locale,
        );
      }
      const document = service.exportDocument(userId, { locale });
      const body = renderCookbookExport(document, format);
      const extension = exportFileExtension(format);
      return {
        status: 200,
        headers: {
          'content-type': exportContentType(format),
          'content-disposition': `attachment; filename="cookella-cookbook.${extension}"`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
        body,
      };
    }

    /* -------------------------------- print ----------------------------- */
    if (head === 'print') {
      if (segments.length !== 1) return errorResponse(404, 'NOT_FOUND', '', locale);
      if (method !== 'GET') {
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '', locale, { allow: 'GET' });
      }
      const document = service.exportDocument(userId, { locale });
      return {
        status: 200,
        headers: {
          'content-type': HTML_TYPE,
          'cache-control': 'no-store',
          'content-security-policy':
            "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
          'x-content-type-options': 'nosniff',
        },
        body: renderCookbookPrintView({ document }),
      };
    }

    return errorResponse(404, 'NOT_FOUND', '', locale);
  } catch (error) {
    if (error instanceof CookbookAuthError) {
      return errorResponse(401, UNAUTHORIZED_CODE, '', locale);
    }
    if (error instanceof CookbookError) {
      if (error.code === 'COLLECTION_NOT_FOUND') {
        return errorResponse(404, 'NOT_FOUND', '', locale);
      }
      const status = error.code === 'INVALID_INPUT' ? 400 : 409;
      return errorResponse(status, error.code, error.message, locale);
    }
    if (error instanceof TypeError) {
      return errorResponse(400, 'INVALID_INPUT', error.message, locale);
    }
    return errorResponse(500, 'INTERNAL_ERROR', '', locale);
  }
}

/** Splits a request URL into the path and query accepted by the handler. */
export function parseRequestUrl(input: {
  url: string;
}): { path: string; query: URLSearchParams } {
  const url = new URL(input.url, 'https://cookella.example');
  return { path: url.pathname, query: url.searchParams };
}

/** Re-exported for callers that build export previews directly. */
export { buildCookbookExport };
