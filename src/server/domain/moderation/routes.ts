/**
 * Framework-agnostic HTTP handler for moderator editorial actions
 * (PRD sections 16, 20 and 23).
 *
 * Routes (optionally prefixed with `/en` or `/fa`):
 *
 *   GET  /moderation/submissions                 list submissions (workflow.write)
 *   GET  /moderation/submissions/:id             submission + reviewer assignments
 *   POST /moderation/submissions/:id/assign-reviewer  { reviewerId, note? }
 *   POST /moderation/submissions/:id/request-changes  { reason }
 *   POST /moderation/submissions/:id/approve          { note? }
 *   POST /moderation/submissions/:id/reject           { reason }
 *   POST /moderation/submissions/:id/publish          { note? }
 *   POST /moderation/submissions/:id/archive          { note? }
 *   GET  /moderation/notifications               caller's own in-app notifications
 *   POST /moderation/notifications/:id/read      mark one own notification read
 *
 * The handler authenticates the caller from the resolved `userId`, loads the
 * caller's role from SQLite, and delegates every action to
 * `EditorialModerationService`, which enforces `workflow.write` and the
 * publication workflow table. Responses are plain `{ status, headers, body }`
 * objects so the Next.js route file and unit tests share one code path.
 *
 * Error envelope: `{ "error": { code, message, details? } }` with
 *   401 UNAUTHORIZED, 403 FORBIDDEN, 404 NOT_FOUND, 405 METHOD_NOT_ALLOWED,
 *   409 ILLEGAL_TRANSITION (typed workflow conflict), 422 VALIDATION_ERROR.
 */
import type { DatabaseSync } from 'node:sqlite';

import { resolveLocaleCode, type LocaleCode } from '../../i18n/locale.ts';
import {
  AdminAuthorizationError,
  hasAdminPermission,
  type AdminActor,
  type AdminRole,
} from '../admin/permissions.ts';
import { WorkflowError } from '../../repositories/workflow.repository.ts';
import { EditorialRepository } from '../../repositories/editorial.repository.ts';
import {
  listNotifications,
  markNotificationRead,
  NotificationError,
} from '../../repositories/notification.repository.ts';
import {
  EditorialConflictError,
  EditorialModerationService,
  EditorialNotFoundError,
  EditorialValidationError,
  type EditorialActionInput,
  type EditorialActionResult,
} from './editorial-actions.ts';
import {
  getModerationStrings,
  type EditorialActionName,
} from './strings.ts';
import { handleReportRoute } from './report-routes.ts';

export interface ModerationRequest {
  readonly method?: string;
  readonly path: string;
  /** Authenticated user id resolved from the session, or null/undefined. */
  readonly userId?: string | null;
  readonly query?:
    | Record<string, string | string[] | undefined>
    | URLSearchParams;
  readonly body?: unknown;
  readonly headers?: Record<string, string | undefined>;
}

export interface ModerationResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export interface ModerationRouteDeps {
  readonly db: DatabaseSync;
  readonly now?: () => Date;
}

const JSON_TYPE = 'application/json; charset=utf-8';

const ACTION_BY_SEGMENT: Readonly<Record<string, EditorialActionName>> =
  Object.freeze({
    'assign-reviewer': 'assign_reviewer',
    'request-changes': 'request_changes',
    approve: 'approve',
    reject: 'reject',
    publish: 'publish',
    archive: 'archive',
  });

function json(
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): ModerationResponse {
  return {
    status,
    headers: {
      'content-type': JSON_TYPE,
      'cache-control': 'no-store',
      ...extraHeaders,
    },
    body: `${JSON.stringify(payload, null, 2)}\n`,
  };
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): ModerationResponse {
  const error: Record<string, unknown> = { code, message };
  if (details !== undefined) error.details = details;
  return json(status, { error }, extraHeaders);
}

function queryValue(
  query: ModerationRequest['query'],
  key: string,
): string | undefined {
  if (query === undefined || query === null) return undefined;
  if (query instanceof URLSearchParams) return query.get(key) ?? undefined;
  const value = query[key];
  if (Array.isArray(value)) return value[0];
  return value;
}

function parseJsonObject(body: unknown): Record<string, unknown> {
  let value = body;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return {};
    try {
      value = JSON.parse(trimmed);
    } catch {
      throw new EditorialValidationError(null, 'Request body must be valid JSON.');
    }
  }
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new EditorialValidationError(
      null,
      'Request body must be a JSON object.',
    );
  }
  return value as Record<string, unknown>;
}

function numericField(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  throw new EditorialValidationError(field, `${field} must be a positive integer.`);
}

function parsePositiveIntSegment(segment: string | undefined): number | null {
  if (segment === undefined || !/^\d+$/.test(segment)) return null;
  const value = Number(segment);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function requestLocale(
  localeFromPath: LocaleCode | null,
  request: ModerationRequest,
): LocaleCode {
  if (localeFromPath !== null) return localeFromPath;
  const fromQuery = queryValue(request.query, 'locale');
  if (fromQuery !== undefined) return resolveLocaleCode(fromQuery);
  const acceptLanguage = request.headers?.['accept-language'];
  if (typeof acceptLanguage === 'string' && acceptLanguage.trim() !== '') {
    return resolveLocaleCode(acceptLanguage.split(',')[0]);
  }
  return 'en';
}

/**
 * Splits a request path into an optional locale prefix and the segments after
 * `/moderation`. Returns null when the path is not under the moderation API.
 */
function splitPath(
  rawPath: unknown,
): { locale: LocaleCode | null; segments: string[] } | null {
  if (typeof rawPath !== 'string') return null;
  let cleaned = rawPath.trim();
  cleaned = cleaned.replace(/[?#].*$/, '');
  const parts = cleaned.split('/').filter((part) => part !== '');
  let locale: LocaleCode | null = null;
  if (parts.length > 0 && (parts[0] === 'en' || parts[0] === 'fa')) {
    locale = parts[0];
    parts.shift();
  }
  if (parts.length > 0 && parts[0] === 'api') parts.shift();
  if (parts[0] !== 'moderation') return null;
  parts.shift();
  return { locale, segments: parts };
}

function actionPayload(
  body: Record<string, unknown>,
): Omit<EditorialActionInput, 'submissionId'> {
  const reviewerId = numericField(body.reviewerId, 'reviewerId');
  const reasonRaw = body.reason ?? body.message;
  const noteRaw = body.note;

  return {
    reviewerId: reviewerId === undefined ? null : reviewerId,
    reason:
      typeof reasonRaw === 'string'
        ? reasonRaw
        : reasonRaw === undefined || reasonRaw === null
          ? null
          : String(reasonRaw),
    note:
      typeof noteRaw === 'string'
        ? noteRaw
        : noteRaw === undefined || noteRaw === null
          ? null
          : String(noteRaw),
  };
}

function mapError(
  error: unknown,
  locale: LocaleCode,
): ModerationResponse {
  const strings = getModerationStrings(locale);
  if (error instanceof AdminAuthorizationError) {
    return errorResponse(403, 'FORBIDDEN', strings.forbidden);
  }
  if (error instanceof EditorialConflictError) {
    return errorResponse(409, error.code, strings.conflict, {
      workflowCode: error.workflowCode,
      from: error.from,
      to: error.to,
    });
  }
  if (error instanceof EditorialValidationError) {
    return errorResponse(422, error.code, error.message, {
      field: error.field,
    });
  }
  if (error instanceof EditorialNotFoundError) {
    return errorResponse(404, 'NOT_FOUND', strings.notFound);
  }
  if (error instanceof WorkflowError) {
    if (error.code === 'SUBMISSION_NOT_FOUND') {
      return errorResponse(404, 'NOT_FOUND', strings.notFound);
    }
    if (error.code === 'INVALID_TRANSITION' || error.code === 'STATE_DISABLED') {
      return errorResponse(409, 'ILLEGAL_TRANSITION', strings.conflict, {
        workflowCode: error.code,
      });
    }
    return errorResponse(422, 'VALIDATION_ERROR', error.message);
  }
  if (error instanceof NotificationError) {
    return errorResponse(500, 'INTERNAL_ERROR', strings.internalError);
  }
  throw error;
}

function serializeSubmission(
  repo: EditorialRepository,
  submission: NonNullable<ReturnType<EditorialRepository['getSubmission']>>,
) {
  const latest = repo.getLatestAssignment(submission.id);
  return {
    ...submission,
    latestAssignment: latest,
  };
}

/**
 * Handles one moderation API request. Throws only for genuinely unexpected
 * failures; all expected authorization, conflict, validation and not-found
 * outcomes are returned as typed JSON error responses.
 */
export function handleModerationRequest(
  request: ModerationRequest,
  deps: ModerationRouteDeps,
): ModerationResponse {
  const split = splitPath(request.path);
  const locale = requestLocale(split?.locale ?? null, request);

  if (split === null) {
    return errorResponse(404, 'NOT_FOUND', getModerationStrings(locale).notFound);
  }

  const method = (request.method ?? 'GET').toUpperCase();

  try {
    // 1. Authentication: resolve a real user from the session-derived id.
    const rawUserId =
      typeof request.userId === 'string' ? request.userId.trim() : '';
    const repo = new EditorialRepository(deps.db);
    const parsedUserId = /^\d+$/.test(rawUserId) ? Number(rawUserId) : NaN;
    const user =
      Number.isSafeInteger(parsedUserId) && parsedUserId > 0
        ? repo.getUser(parsedUserId)
        : null;
    if (user === null) {
      return errorResponse(
        401,
        'UNAUTHORIZED',
        getModerationStrings(locale).unauthorized,
      );
    }
    const actor: AdminActor = { id: user.id, role: user.role as AdminRole };
    const service = new EditorialModerationService(deps.db, {
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    const segments = split.segments;

    // 2. Own notifications: available to any authenticated user.
    if (segments[0] === 'notifications') {
      if (segments.length === 1) {
        if (method !== 'GET') {
          return errorResponse(
            405,
            'METHOD_NOT_ALLOWED',
            getModerationStrings(locale).methodNotAllowed,
            undefined,
            { allow: 'GET' },
          );
        }
        const limitRaw = queryValue(request.query, 'limit');
        const limit =
          limitRaw !== undefined && /^\d+$/.test(limitRaw)
            ? Number(limitRaw)
            : undefined;
        const notifications = listNotifications(deps.db, {
          userId: user.id,
          ...(queryValue(request.query, 'type') === undefined
            ? {}
            : { type: queryValue(request.query, 'type') }),
          ...(queryValue(request.query, 'unreadOnly') === 'true' ||
          queryValue(request.query, 'unreadOnly') === '1'
            ? { unreadOnly: true }
            : {}),
          ...(limit === undefined ? {} : { limit }),
        });
        return json(200, { notifications });
      }
      if (segments.length === 3 && segments[2] === 'read') {
        if (method !== 'POST') {
          return errorResponse(
            405,
            'METHOD_NOT_ALLOWED',
            getModerationStrings(locale).methodNotAllowed,
            undefined,
            { allow: 'POST' },
          );
        }
        const notificationId = parsePositiveIntSegment(segments[1]);
        if (notificationId === null) {
          return errorResponse(
            404,
            'NOT_FOUND',
            getModerationStrings(locale).notFound,
          );
        }
        const updated = markNotificationRead(
          deps.db,
          user.id,
          notificationId,
          deps.now,
        );
        if (updated === null) {
          return errorResponse(
            404,
            'NOT_FOUND',
            getModerationStrings(locale).notFound,
          );
        }
        return json(200, { notification: updated });
      }
      return errorResponse(404, 'NOT_FOUND', getModerationStrings(locale).notFound);
    }

    // 3. Unified reporting and moderation queue under /moderation/reports.
    if (segments[0] === 'reports') {
      return handleReportRoute({
        user: { id: user.id, role: user.role },
        method,
        segments: segments.slice(1),
        query: request.query,
        body: request.body,
        db: deps.db,
        ...(deps.now === undefined ? {} : { now: deps.now }),
      });
    }

    // 4. Moderator submission routes.
    if (segments[0] !== 'submissions') {
      return errorResponse(404, 'NOT_FOUND', getModerationStrings(locale).notFound);
    }

    if (segments.length === 1) {
      if (method !== 'GET') {
        return errorResponse(
          405,
          'METHOD_NOT_ALLOWED',
          getModerationStrings(locale).methodNotAllowed,
          undefined,
          { allow: 'GET' },
        );
      }
      assertCanModerate(actor);
      const status = queryValue(request.query, 'status');
      const limitRaw = queryValue(request.query, 'limit');
      const offsetRaw = queryValue(request.query, 'offset');
      const assignedRaw = queryValue(request.query, 'assignedEditorId');
      const submissions = repo.listSubmissions({
        ...(status === undefined ? {} : { status }),
        ...(limitRaw !== undefined && /^\d+$/.test(limitRaw)
          ? { limit: Number(limitRaw) }
          : {}),
        ...(offsetRaw !== undefined && /^\d+$/.test(offsetRaw)
          ? { offset: Number(offsetRaw) }
          : {}),
        ...(assignedRaw !== undefined && /^\d+$/.test(assignedRaw)
          ? { assignedEditorId: Number(assignedRaw) }
          : {}),
      });
      return json(200, {
        submissions: submissions.map((submission) =>
          serializeSubmission(repo, submission),
        ),
      });
    }

    const submissionId = parsePositiveIntSegment(segments[1]);
    if (submissionId === null) {
      return errorResponse(404, 'NOT_FOUND', getModerationStrings(locale).notFound);
    }

    if (segments.length === 2) {
      if (method !== 'GET') {
        return errorResponse(
          405,
          'METHOD_NOT_ALLOWED',
          getModerationStrings(locale).methodNotAllowed,
          undefined,
          { allow: 'GET' },
        );
      }
      assertCanModerate(actor);
      const submission = repo.getSubmission(submissionId);
      if (submission === null) {
        return errorResponse(404, 'NOT_FOUND', getModerationStrings(locale).notFound);
      }
      return json(200, {
        submission,
        latestAssignment: repo.getLatestAssignment(submissionId),
        assignments: repo.listAssignments(submissionId),
      });
    }

    if (segments.length === 3) {
      const action = ACTION_BY_SEGMENT[segments[2] ?? ''];
      if (action === undefined) {
        return errorResponse(404, 'NOT_FOUND', getModerationStrings(locale).notFound);
      }
      if (method !== 'POST') {
        return errorResponse(
          405,
          'METHOD_NOT_ALLOWED',
          getModerationStrings(locale).methodNotAllowed,
          undefined,
          { allow: 'POST' },
        );
      }
      const body = parseJsonObject(request.body);
      const input = actionPayload(body);
      // Authorization is enforced first inside `execute`, before validation.
      const result: EditorialActionResult = service.execute(actor, action, {
        submissionId,
        reviewerId: input.reviewerId,
        reason: input.reason,
        note: input.note,
      });
      return json(200, result);
    }

    return errorResponse(404, 'NOT_FOUND', getModerationStrings(locale).notFound);
  } catch (error) {
    return mapError(error, locale);
  }
}

function assertCanModerate(actor: AdminActor): void {
  if (!hasAdminPermission(actor.role, 'workflow.write')) {
    throw new AdminAuthorizationError(
      `Role "${actor.role}" is not allowed to perform workflow.write.`,
    );
  }
}
