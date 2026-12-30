/**
 * Unified reporting and moderation queue service (PRD sections 16, 19, 20
 * and 21).
 *
 * Wraps `ReportRepository` with the rules that must hold around every
 * moderator decision:
 *
 *  - any authenticated user may file a report; duplicate reports by the same
 *    reporter on the same target collapse into the existing row,
 *  - only roles holding `workflow.write` (moderator, editor, content_admin,
 *    super_admin) may read the queue or resolve reports,
 *  - every resolution action runs in one savepoint that updates the report,
 *    optionally hides or warns on the target, appends an `audit_log` entry
 *    (`report.dismiss`, `report.hide_content`, `report.warn_user`,
 *    `report.escalate`) and creates a localized `moderation_outcome`
 *    notification for the reporter (plus a warning notification for the
 *    target's author when `warn_user` is chosen),
 *  - terminal reports (resolved/dismissed) cannot be resolved again;
 *    escalated reports stay in the active queue with critical severity until
 *    a moderator dismisses, hides or warns.
 */
import type { DatabaseSync } from 'node:sqlite';

import {
  AdminAuthorizationError,
  assertAdminPermission,
  type AdminActor,
} from '../admin/permissions.ts';
import { appendAuditLog, ensureAuditLogTable } from '../../repositories/audit.repository.ts';
import {
  createNotification,
  type NotificationRecord,
} from '../../repositories/notification.repository.ts';
import {
  ReportError,
  ReportRepository,
  RESOLUTION_ACTIONS,
  MAX_RESOLUTION_NOTE_LENGTH,
  type ApplyResolutionInput,
  type ContentListItem,
  type CreateReportInput,
  type CreateReportOutcome,
  type HiddenContentRecord,
  type ReportQueueOptions,
  type ReportQueuePage,
  type ReportRecord,
  type ReportStatus,
  type ResolutionAction,
} from '../../repositories/report.repository.ts';
import { getReportStrings } from './report-strings.ts';
import { isoNow, isPlainObject, withSavepoint } from '../../repositories/sql-utils.ts';

export { ReportError, isReportError } from '../../repositories/report.repository.ts';

export interface ReportModerationServiceOptions {
  readonly now?: () => Date;
}

export interface ResolveReportInput {
  readonly reportId: number;
  readonly action: ResolutionAction;
  readonly note?: string | null;
}

export interface ResolveReportResult {
  readonly report: ReportRecord;
  readonly action: ResolutionAction;
  readonly auditId: number;
  readonly hiddenContent: HiddenContentRecord | null;
  readonly notifications: NotificationRecord[];
}

function snapshot(report: ReportRecord): Record<string, unknown> {
  return {
    id: report.id,
    status: report.status,
    severity: report.severity,
    escalated: report.escalated,
    reportCount: report.reportCount,
    resolutionAction: report.resolutionAction,
    resolutionNote: report.resolutionNote,
    handledBy: report.handledBy,
    resolvedAt: report.resolvedAt,
    targetType: report.targetType,
    targetId: report.targetId,
    reason: report.reason,
  };
}

export class ReportModerationService {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private readonly repo: ReportRepository;

  constructor(db: DatabaseSync, options: ReportModerationServiceOptions = {}) {
    this.db = db;
    this.clock = options.now ?? (() => new Date());
    this.repo = new ReportRepository(db, { now: this.clock });
    ensureAuditLogTable(db);
  }

  private nowIso(): string {
    return isoNow(this.clock);
  }

  /** Files a report on behalf of an authenticated user; collapses duplicates. */
  submitReport(input: CreateReportInput): CreateReportOutcome {
    return this.repo.createReport(input);
  }

  /** Moderator queue (requires `workflow.write`). */
  listQueue(actor: AdminActor, options: ReportQueueOptions = {}): ReportQueuePage {
    assertAdminPermission(actor, 'workflow.write');
    return this.repo.listQueue(options);
  }

  /** One report for a moderator (requires `workflow.write`). */
  getReportForModerator(actor: AdminActor, reportId: number): ReportRecord {
    assertAdminPermission(actor, 'workflow.write');
    if (typeof reportId !== 'number' || !Number.isInteger(reportId) || reportId <= 0) {
      throw new ReportError('REPORT_NOT_FOUND', 'reportId must be a positive integer.');
    }
    const report = this.repo.getReport(reportId);
    if (report === null) {
      throw new ReportError('REPORT_NOT_FOUND', `Report ${reportId} does not exist.`);
    }
    return report;
  }

  /** Public content listing for one target type (hidden rows excluded). */
  listPublicContent(targetType: Parameters<ReportRepository['listPublicContent']>[0]): ContentListItem[] {
    return this.repo.listPublicContent(targetType);
  }

  /** Moderator content listing for one target type (hidden rows included). */
  listContentForModerators(
    actor: AdminActor,
    targetType: Parameters<ReportRepository['listContentForModerators']>[0],
  ): ContentListItem[] {
    assertAdminPermission(actor, 'workflow.write');
    return this.repo.listContentForModerators(targetType);
  }

  /**
   * Resolves an active report with one of four actions. Writes audit and
   * reporter notification inside the same savepoint as the state change.
   */
  resolve(actor: AdminActor, input: ResolveReportInput): ResolveReportResult {
    assertAdminPermission(actor, 'workflow.write');
    if (!isPlainObject(input)) {
      throw new ReportError('INVALID_ACTION', 'Resolution input must be an object.');
    }
    const action = (input as { action?: unknown }).action;
    if (
      typeof action !== 'string' ||
      !(RESOLUTION_ACTIONS as readonly string[]).includes(action)
    ) {
      throw new ReportError(
        'INVALID_ACTION',
        `action must be one of: ${RESOLUTION_ACTIONS.join(', ')}.`,
      );
    }
    const resolvedAction = action as ResolutionAction;
    const reportId = (input as { reportId?: unknown }).reportId;
    if (typeof reportId !== 'number' || !Number.isInteger(reportId) || reportId <= 0) {
      throw new ReportError('REPORT_NOT_FOUND', 'reportId must be a positive integer.');
    }
    const rawNote = (input as { note?: unknown }).note;
    if (rawNote !== undefined && rawNote !== null && typeof rawNote !== 'string') {
      throw new ReportError('INVALID_NOTE', 'note must be a string.');
    }
    const trimmedNote = typeof rawNote === 'string' ? rawNote.trim() : '';
    if (trimmedNote.length > MAX_RESOLUTION_NOTE_LENGTH) {
      throw new ReportError(
        'INVALID_NOTE',
        `note must be at most ${MAX_RESOLUTION_NOTE_LENGTH} characters.`,
      );
    }
    const note = trimmedNote === '' ? null : trimmedNote;

    const report = this.repo.getReport(reportId);
    if (report === null) {
      throw new ReportError('REPORT_NOT_FOUND', `Report ${reportId} does not exist.`);
    }
    if (report.status === 'resolved' || report.status === 'dismissed') {
      throw new ReportError(
        'REPORT_ALREADY_RESOLVED',
        `Report ${reportId} is already ${report.status}.`,
      );
    }

    const ts = this.nowIso();
    const reporterLocale = report.reporterId === null
      ? 'en'
      : this.repo.getUserLanguage(report.reporterId);
    const strings = getReportStrings(reporterLocale);

    return withSavepoint(this.db, () => {
      let hiddenContent: HiddenContentRecord | null = null;
      let targetAuthorId: number | null = null;
      let nextStatus: ReportStatus;
      let nextSeverity = report.severity;
      let nextEscalated = report.escalated;
      let resolvedAt: string | null = null;

      switch (resolvedAction) {
        case 'dismiss':
          nextStatus = 'dismissed';
          resolvedAt = ts;
          break;
        case 'hide_content': {
          const target = this.repo.findTarget(report.targetType, report.targetId);
          if (!target.exists) {
            throw new ReportError(
              'TARGET_NOT_FOUND',
              `Target ${report.targetType} ${report.targetId} does not exist.`,
            );
          }
          hiddenContent = this.repo.hideTarget({
            targetType: report.targetType,
            targetId: report.targetId,
            reportId: report.id,
            hiddenBy: actor.id,
            reason: report.reason,
            hiddenAt: ts,
          });
          targetAuthorId = target.authorId;
          nextStatus = 'resolved';
          resolvedAt = ts;
          break;
        }
        case 'warn_user': {
          const target = this.repo.findTarget(report.targetType, report.targetId);
          if (!target.exists) {
            throw new ReportError(
              'TARGET_NOT_FOUND',
              `Target ${report.targetType} ${report.targetId} does not exist.`,
            );
          }
          if (target.authorId === null) {
            throw new ReportError(
              'TARGET_OWNER_NOT_FOUND',
              `Target ${report.targetType} ${report.targetId} has no owner to warn.`,
            );
          }
          const owner = this.repo.findTarget('user', target.authorId);
          if (!owner.exists) {
            throw new ReportError(
              'TARGET_OWNER_NOT_FOUND',
              `Owner ${target.authorId} of target ${report.targetType} ${report.targetId} does not exist.`,
            );
          }
          targetAuthorId = target.authorId;
          nextStatus = 'resolved';
          resolvedAt = ts;
          break;
        }
        case 'escalate':
          nextStatus = 'reviewing';
          nextSeverity = 'critical';
          nextEscalated = true;
          resolvedAt = null;
          break;
      }

      const update: ApplyResolutionInput = {
        reportId: report.id,
        status: nextStatus,
        severity: nextSeverity,
        resolutionAction: resolvedAction,
        handledBy: actor.id,
        note,
        escalated: nextEscalated,
        resolvedAt,
        updatedAt: ts,
      };
      const updated = this.repo.applyResolution(update);

      const auditId = appendAuditLog(
        this.db,
        {
          actorId: actor.id,
          action: `report.${resolvedAction}`,
          entityType: 'report',
          entityId: report.id,
          beforeState: snapshot(report),
          afterState: {
            ...snapshot(updated),
            ...(hiddenContent === null
              ? {}
              : {
                  hiddenContent: {
                    targetType: hiddenContent.targetType,
                    targetId: hiddenContent.targetId,
                    hiddenAt: hiddenContent.hiddenAt,
                  },
                }),
            ...(targetAuthorId === null ? {} : { targetAuthorId }),
          },
          createdAt: ts,
        },
        this.clock,
      );

      const notifications: NotificationRecord[] = [];
      const baseData = {
        reportId: report.id,
        action: resolvedAction,
        status: updated.status,
        targetType: report.targetType,
        targetId: report.targetId,
        reason: report.reason,
        auditId,
      };

      if (report.reporterId !== null) {
        const copy = strings.reporter[resolvedAction];
        notifications.push(
          createNotification(
            this.db,
            {
              userId: report.reporterId,
              type: 'moderation_outcome',
              title: copy.title,
              body: copy.body,
              data: baseData,
            },
            this.clock,
          ),
        );
      }

      if (resolvedAction === 'warn_user' && targetAuthorId !== null) {
        const ownerLocale = this.repo.getUserLanguage(targetAuthorId);
        const warning = getReportStrings(ownerLocale).warning;
        notifications.push(
          createNotification(
            this.db,
            {
              userId: targetAuthorId,
              type: 'moderation_outcome',
              title: warning.title,
              body: warning.body,
              data: { ...baseData, warning: true },
            },
            this.clock,
          ),
        );
      }

      return {
        report: updated,
        action: resolvedAction,
        auditId,
        hiddenContent,
        notifications,
      };
    });
  }
}

export { AdminAuthorizationError };
