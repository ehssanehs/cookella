/**
 * Bilingual copy for report-resolution notifications (PRD sections 12, 19
 * and 26). Every resolution action notifies the reporter in their preferred
 * language, and `warn_user` additionally sends a warning to the author of the
 * reported content.
 */
import type { ResolutionAction } from '../../repositories/report.repository.ts';

export type ReportLocale = 'en' | 'fa';

export interface NotificationCopy {
  readonly title: string;
  readonly body: string;
}

export interface ReportStrings {
  readonly reporter: Readonly<Record<ResolutionAction, NotificationCopy>>;
  readonly warning: NotificationCopy;
}

export const REPORT_STRINGS: Readonly<Record<ReportLocale, ReportStrings>> = Object.freeze({
  en: Object.freeze({
    reporter: Object.freeze({
      dismiss: Object.freeze({
        title: 'Report reviewed',
        body: 'Thank you for your report. After review, no action was needed.',
      }),
      hide_content: Object.freeze({
        title: 'Report resolved',
        body: 'Thank you for your report. The reported content has been hidden pending correction.',
      }),
      warn_user: Object.freeze({
        title: 'Report resolved',
        body: 'Thank you for your report. The reported account has been warned.',
      }),
      escalate: Object.freeze({
        title: 'Report escalated',
        body: 'Thank you for your report. It has been escalated to a senior moderator for further review.',
      }),
    }),
    warning: Object.freeze({
      title: 'Moderation warning',
      body: 'A moderator reviewed content you posted and issued a warning. Please follow the community guidelines; repeated violations may lead to restrictions.',
    }),
  }),
  fa: Object.freeze({
    reporter: Object.freeze({
      dismiss: Object.freeze({
        title: 'بررسی گزارش',
        body: 'از گزارش شما سپاسگزاریم. پس از بررسی، اقدامی لازم نبود.',
      }),
      hide_content: Object.freeze({
        title: 'گزارش رسیدگی شد',
        body: 'از گزارش شما سپاسگزاریم. محتوای گزارش‌شده تا زمان اصلاح پنهان شد.',
      }),
      warn_user: Object.freeze({
        title: 'گزارش رسیدگی شد',
        body: 'از گزارش شما سپاسگزاریم. به حساب گزارش‌شده هشدار داده شد.',
      }),
      escalate: Object.freeze({
        title: 'گزارش ارجاع شد',
        body: 'از گزارش شما سپاسگزاریم. گزارش شما برای بررسی بیشتر به ناظر ارشد ارجاع شد.',
      }),
    }),
    warning: Object.freeze({
      title: 'هشدار نظارتی',
      body: 'محتوای منتشرشدهٔ شما توسط ناظر بررسی شد و هشدار دریافت کردید. لطفاً قوانین جامعه را رعایت کنید؛ تخلف مکرر ممکن است به محدودیت منجر شود.',
    }),
  }),
});

export function getReportStrings(locale: unknown): ReportStrings {
  return locale === 'fa' ? REPORT_STRINGS.fa : REPORT_STRINGS.en;
}
