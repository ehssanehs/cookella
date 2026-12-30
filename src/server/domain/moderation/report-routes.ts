/**
 * HTTP surface for the unified reporting and moderation queue.
 *
 * Mounted under `/moderation/reports` by `handleModerationRequest`:
 *
 *   POST /moderation/reports             file a report (any signed-in user)
 *   GET  /moderation/reports             moderator queue (workflow.write)
 *   GET  /moderation/reports/:id         one report (workflow.write)
 *   POST /moderation/reports/:id/resolve { action, note? } (workflow.write)
 *
 * Query filters on the queue: status, targetType, targetId, reason,
 * severity, minSeverity, reporterId, escalated, limit, offset.
 */
import type { DatabaseSync } from 'node:sqlite';

import { AdminAuthorizationError, type AdminActor } from '../admin/permissions.ts';
import {
  ReportError,
  REPORT_REASONS,
  REPORT_SEVERITIES,
  REPORT_TARGET_TYPES,
  type ReportQueueOptions,
  type ReportQueueStatusFilter,
  type ReportReason,
  type ReportSeverity,
  type ReportTargetType,
  type ResolutionAction,
} from '../../repositories/report.repository.ts';
import {
  ReportModerationService,
  type ResolveReportInput,
} from './report-queue.ts';

export interface ReportRouteRequest {
  readonly user: { readonly id: number; readonly role: string };
  readonly method: string;
  /** Path segments after `/moderation/reports`. */
  readonly segments: readonly string[];
  readonly query?:
    | Record<string, string | string[] | undefined>
    | URLSearchParams;
  readonly body?: unknown;
  readonly db: DatabaseSync;
  readonly now?: () => Date;
}

export interface ReportRouteResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

const JSON_TYPE = 'application/json; charset=utf-8';

function json(status: number, payload: unknown, extra: Record<string, string> = {}): ReportRouteResponse {
  return {
    status,
    headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store', ...extra },
    body: `${JSON.stringify(payload, null, 2)}\n`,
  };
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
  extra: Record<string, string> = {},
): ReportRouteResponse {
  const error: Record<string, unknown> = { code, message };
  if (details !== undefined) error.details = details;
  return json(status, { error }, extra);
}

function queryValue(query: ReportRouteRequest['query'], key: string): string | undefined {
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
      throw new ReportError('INVALID_REPORT', 'Request body must be valid JSON.');
    }
  }
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ReportError('INVALID_REPORT', 'Request body must be a JSON object.');
  }
  return value as Record<string, unknown>;
}

function parsePositiveIntSegment(segment: string | undefined): number | null {
  if (segment === undefined || !/^\d+$/.test(segment)) return null;
  const value = Number(segment);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parsePositiveIntQuery(value: string | undefined, field: string): number | undefined {
  if (value === undefined || value === '') return undefined;
  if (!/^\d+$/.test(value)) {
    throw new ReportError('INVALID_FILTER', `${field} must be a positive integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ReportError('INVALID_FILTER', `${field} must be a positive integer.`);
  }
  return parsed;
}

function parseQueueOptions(query: ReportRouteRequest['query']): ReportQueueOptions {
  const options: Record<string, unknown> = {};
  const status = queryValue(query, 'status');
  if (status !== undefined && status !== '') {
    options.status = status as ReportQueueStatusFilter;
  }
  const targetType = queryValue(query, 'targetType');
  if (targetType !== undefined && targetType !== '') {
    if (!(REPORT_TARGET_TYPES as readonly string[]).includes(targetType)) {
      throw new ReportError(
        'INVALID_FILTER',
        `targetType must be one of: ${REPORT_TARGET_TYPES.join(', ')}.`,
      );
    }
    options.targetType = targetType as ReportTargetType;
  }
  const targetId = parsePositiveIntQuery(queryValue(query, 'targetId'), 'targetId');
  if (targetId !== undefined) options.targetId = targetId;
  const reason = queryValue(query, 'reason');
  if (reason !== undefined && reason !== '') {
    if (!(REPORT_REASONS as readonly string[]).includes(reason)) {
      throw new ReportError(
        'INVALID_FILTER',
        `reason must be one of: ${REPORT_REASONS.join(', ')}.`,
      );
    }
    options.reason = reason as ReportReason;
  }
  for (const key of ['severity', 'minSeverity'] as const) {
    const value = queryValue(query, key);
    if (value !== undefined && value !== '') {
      if (!(REPORT_SEVERITIES as readonly string[]).includes(value)) {
        throw new ReportError(
          'INVALID_FILTER',
          `${key} must be one of: ${REPORT_SEVERITIES.join(', ')}.`,
        );
      }
      options[key] = value as ReportSeverity;
    }
  }
  const reporterId = parsePositiveIntQuery(queryValue(query, 'reporterId'), 'reporterId');
  if (reporterId !== undefined) options.reporterId = reporterId;
  const escalated = queryValue(query, 'escalated');
  if (escalated === 'true' || escalated === '1') options.escalated = true;
  if (escalated === 'false' || escalated === '0') options.escalated = false;
  const limit = parsePositiveIntQuery(queryValue(query, 'limit'), 'limit');
  if (limit !== undefined) options.limit = limit;
  const offsetRaw = queryValue(query, 'offset');
  if (offsetRaw !== undefined && offsetRaw !== '') {
    if (!/^\d+$/.test(offsetRaw)) {
      throw new ReportError('INVALID_FILTER', 'offset must be a non-negative integer.');
    }
    options.offset = Number(offsetRaw);
  }
  return options as unknown as ReportQueueOptions;
}

function mapError(error: unknown): ReportRouteResponse {
  if (error instanceof AdminAuthorizationError) {
    return errorResponse(403, 'FORBIDDEN', error.message);
  }
  if (error instanceof ReportError) {
    switch (error.code) {
      case 'REPORT_NOT_FOUND':
        return errorResponse(404, 'NOT_FOUND', error.message);
      case 'REPORT_ALREADY_RESOLVED':
        return errorResponse(409, 'CONFLICT', error.message);
      case 'TARGET_NOT_FOUND':
      case 'TARGET_OWNER_NOT_FOUND':
        return errorResponse(422, error.code, error.message);
      default:
        return errorResponse(422, error.code, error.message);
    }
  }
  throw error;
}

/** Handles one request below `/moderation/reports`. */
export function handleReportRoute(request: ReportRouteRequest): ReportRouteResponse {
  const method = request.method.toUpperCase();
  const actor: AdminActor = { id: request.user.id, role: request.user.role };
  const service = new ReportModerationService(
    request.db,
    request.now === undefined ? {} : { now: request.now },
  );

  try {
    const segments = request.segments;

    if (segments.length === 0) {
      if (method === 'GET') {
        const options = parseQueueOptions(request.query);
        const page = service.listQueue(actor, options);
        return json(200, page);
      }
      if (method === 'POST') {
        const body = parseJsonObject(request.body);
        const detailsValue = body.details;
        const details =
          detailsValue === undefined || detailsValue === null
            ? null
            : typeof detailsValue === 'string'
              ? detailsValue
              : String(detailsValue);
        const outcome = service.submitReport({
          reporterId: actor.id,
          targetType: body.targetType as ReportTargetType,
          targetId: body.targetId as number,
          reason: body.reason as ReportReason,
          details,
        });
        return json(outcome.collapsed ? 200 : 201, {
          report: outcome.report,
          collapsed: outcome.collapsed,
        });
      }
      return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', undefined, {
        allow: 'GET, POST',
      });
    }

    const reportId = parsePositiveIntSegment(segments[0]);
    if (reportId === null) {
      return errorResponse(404, 'NOT_FOUND', 'Not found.');
    }

    if (segments.length === 1) {
      if (method !== 'GET') {
        return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', undefined, {
          allow: 'GET',
        });
      }
      const report = service.getReportForModerator(actor, reportId);
      return json(200, { report });
    }

    if (segments.length === 2 && segments[1] === 'resolve') {
      if (method !== 'POST') {
        return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', undefined, {
          allow: 'POST',
        });
      }
      const body = parseJsonObject(request.body);
      const input: ResolveReportInput = {
        reportId,
        action: body.action as ResolutionAction,
        note:
          body.note === undefined || body.note === null
            ? null
            : typeof body.note === 'string'
              ? body.note
              : String(body.note),
      };
      const result = service.resolve(actor, input);
      return json(200, result);
    }

    return errorResponse(404, 'NOT_FOUND', 'Not found.');
  } catch (error) {
    return mapError(error);
  }
}
