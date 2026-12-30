/**
 * Localized empty-state component used by the country and region pages.
 *
 * It is a server component (no client bundle): the rendered text comes from
 * `buildEmptyState`, which reads the en/fa dictionary in
 * `src/server/domain/discovery/dictionary.ts`. The resolved message key is
 * exposed as `data-message-key` so tests and analytics can assert which
 * dictionary entry was shown.
 *
 * Styling uses CSS logical properties only, so the layout mirrors correctly in
 * Persian (`dir="rtl"`).
 */
import { buildEmptyState } from '../../server/domain/discovery/empty-state.ts';
import type { DiscoveryMessageKey } from '../../server/domain/discovery/dictionary.ts';

export interface EmptyStateProps {
  /** Route locale (`en` or `fa`); unknown values fall back to English. */
  locale: string;
  /** Dictionary key of the informative message to render. */
  messageKey: DiscoveryMessageKey;
  /** Optional extra class name. */
  className?: string;
}

export function EmptyState({ locale, messageKey, className }: EmptyStateProps) {
  const content = buildEmptyState(locale, messageKey);
  return (
    <section
      className={className === undefined ? 'empty-state' : `empty-state ${className}`}
      role="status"
      aria-live="polite"
      lang={content.locale}
      dir={content.direction}
      data-empty-state="true"
      data-message-key={content.messageKey}
      style={{
        marginBlock: '1.5rem',
        paddingBlock: '1.25rem',
        paddingInline: '1.25rem',
        borderInlineStart: '4px solid #b45309',
        borderRadius: '0.5rem',
        backgroundColor: '#fffbeb',
        color: '#3f2a0a',
      }}
    >
      <h2 style={{ marginBlockEnd: '0.25rem', fontSize: '1.05rem' }}>
        {content.heading}
      </h2>
      <p style={{ marginBlock: 0 }}>{content.message}</p>
    </section>
  );
}

export default EmptyState;
