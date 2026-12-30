/**
 * Bilingual copy for moderator editorial actions and their notifications
 * (PRD sections 12 and 26).
 *
 * Every notification the editorial workflow creates is stored localized in
 * the submitter's preferred language (`en` or `fa`), and API error messages
 * are localized from the request locale. Persian strings are written in
 * Persian script; English strings never contain Persian text and vice versa.
 */
import type { LocaleCode } from '../../i18n/locale.ts';

export type EditorialActionName =
  | 'assign_reviewer'
  | 'request_changes'
  | 'approve'
  | 'reject'
  | 'publish'
  | 'archive';

export interface EditorialNotificationCopy {
  readonly title: string;
  readonly body: string;
}

export interface NotificationCopyContext {
  readonly submissionTitle: string;
  readonly reason: string | null;
  readonly note: string | null;
  readonly reviewerName: string | null;
}

function englishCopy(
  action: EditorialActionName,
  context: NotificationCopyContext,
): EditorialNotificationCopy {
  const title = context.submissionTitle;
  switch (action) {
    case 'assign_reviewer':
      return {
        title: 'Your submission is under review',
        body: `"${title}" has been assigned to ${context.reviewerName ?? 'an editor'} for editorial review.`,
      };
    case 'request_changes':
      return {
        title: 'Changes requested for your submission',
        body: `The editorial team requested changes to "${title}": ${context.reason ?? ''}`,
      };
    case 'approve':
      return {
        title: 'Your submission was approved',
        body: `"${title}" was approved and is ready to be published.`,
      };
    case 'reject':
      return {
        title: 'Your submission was rejected',
        body: `"${title}" was rejected. Reason: ${context.reason ?? ''}`,
      };
    case 'publish':
      return {
        title: 'Your submission was published',
        body: `"${title}" is now published on Cookella.`,
      };
    case 'archive':
      return {
        title: 'Your submission was archived',
        body:
          context.note === null
            ? `"${title}" was archived.`
            : `"${title}" was archived. Note: ${context.note}`,
      };
  }
}

function persianCopy(
  action: EditorialActionName,
  context: NotificationCopyContext,
): EditorialNotificationCopy {
  const title = context.submissionTitle;
  switch (action) {
    case 'assign_reviewer':
      return {
        title: 'ارسال شما در حال بررسی است',
        body: `«${title}» برای بررسی تحریریه به ${context.reviewerName ?? 'یکی از ویرایشگران'} ارجاع شد.`,
      };
    case 'request_changes':
      return {
        title: 'درخواست اصلاح برای ارسال شما',
        body: `تیم تحریریه برای «${title}» درخواست اصلاح داد: ${context.reason ?? ''}`,
      };
    case 'approve':
      return {
        title: 'ارسال شما تأیید شد',
        body: `«${title}» تأیید شد و آماده انتشار است.`,
      };
    case 'reject':
      return {
        title: 'ارسال شما رد شد',
        body: `«${title}» رد شد. دلیل: ${context.reason ?? ''}`,
      };
    case 'publish':
      return {
        title: 'ارسال شما منتشر شد',
        body: `«${title}» اکنون در کوکلا منتشر شده است.`,
      };
    case 'archive':
      return {
        title: 'ارسال شما بایگانی شد',
        body:
          context.note === null
            ? `«${title}» بایگانی شد.`
            : `«${title}» بایگانی شد. یادداشت: ${context.note}`,
      };
  }
}

/** Builds the localized notification title/body for an editorial action. */
export function buildEditorialNotificationCopy(
  locale: LocaleCode,
  action: EditorialActionName,
  context: NotificationCopyContext,
): EditorialNotificationCopy {
  return locale === 'fa'
    ? persianCopy(action, context)
    : englishCopy(action, context);
}

/**
 * Notification `type` column value for each action. Status changes use
 * `submission_status`; rejections and archives — the moderation outcomes —
 * use `moderation_outcome`.
 */
export function notificationTypeForAction(
  action: EditorialActionName,
): 'submission_status' | 'moderation_outcome' {
  return action === 'reject' || action === 'archive'
    ? 'moderation_outcome'
    : 'submission_status';
}

export interface ModerationStrings {
  readonly unauthorized: string;
  readonly forbidden: string;
  readonly notFound: string;
  readonly methodNotAllowed: string;
  readonly invalidRequest: string;
  readonly conflict: string;
  readonly internalError: string;
}

const STRINGS: Readonly<Record<LocaleCode, ModerationStrings>> = Object.freeze({
  en: Object.freeze({
    unauthorized: 'Authentication is required to use the moderation API.',
    forbidden: 'You do not have permission to perform this editorial action.',
    notFound: 'The requested moderation resource was not found.',
    methodNotAllowed: 'This HTTP method is not allowed for the requested resource.',
    invalidRequest: 'The request payload is invalid.',
    conflict: 'The submission cannot make that workflow transition.',
    internalError: 'The moderation request could not be completed.',
  }),
  fa: Object.freeze({
    unauthorized: 'برای استفاده از رابط مدیریت محتوا باید وارد حساب خود شوید.',
    forbidden: 'شما اجازه انجام این اقدام تحریریه را ندارید.',
    notFound: 'منبع درخواستی در بخش مدیریت محتوا یافت نشد.',
    methodNotAllowed: 'این روش درخواست برای این منبع مجاز نیست.',
    invalidRequest: 'داده‌های ارسالی نامعتبر است.',
    conflict: 'این ارسال نمی‌تواند به وضعیت درخواستی منتقل شود.',
    internalError: 'درخواست مدیریت محتوا تکمیل نشد.',
  }),
});

/** Localized API strings; unknown locales fall back to English. */
export function getModerationStrings(locale: unknown): ModerationStrings {
  return locale === 'fa' ? STRINGS.fa : STRINGS.en;
}
