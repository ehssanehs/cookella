/**
 * Framework-agnostic empty-state view model for the discovery pages.
 *
 * `buildEmptyState` turns a dictionary message key into the localized content
 * the `EmptyState` React component renders: a heading, an informative message
 * and the message key itself (exposed as a `data-message-key` attribute so
 * tests and analytics can assert which dictionary entry was shown).
 *
 * The function is pure and has no React dependency, which lets node --test
 * exercise the exact content the component renders without a DOM. The React
 * wrapper lives in `src/components/discovery/EmptyState.tsx`.
 */
import {
  getDiscoveryMessage,
  isDiscoveryMessageKey,
  type DiscoveryMessageKey,
} from './dictionary.ts';
import {
  getDirection,
  resolveLocaleCode,
  type LocaleCode,
  type TextDirection,
} from '../../i18n/locale.ts';

/** Fallback used when a caller supplies a key that is not in the dictionary. */
export const EMPTY_STATE_FALLBACK_KEY: DiscoveryMessageKey = 'recipes.empty';

/** Heading key paired with every empty-state message. */
export const EMPTY_STATE_HEADING_KEY: DiscoveryMessageKey = 'empty.heading';

/** Rendered content of one empty state. */
export interface EmptyStateModel {
  readonly kind: 'empty-state';
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  /** The dictionary key that was rendered. */
  readonly messageKey: DiscoveryMessageKey;
  /** Dictionary key of the heading. */
  readonly headingKey: DiscoveryMessageKey;
  /** Localized heading text. */
  readonly heading: string;
  /** Localized informative message text. */
  readonly message: string;
  /** True when the message is a non-empty dictionary sentence. */
  readonly informative: boolean;
}

/**
 * Builds the localized empty-state content for `locale` and `messageKey`.
 * Unknown keys fall back to the generic "no recipes" message rather than
 * throwing or rendering an empty box.
 */
export function buildEmptyState(
  locale: unknown,
  messageKey: DiscoveryMessageKey,
): EmptyStateModel {
  const code = resolveLocaleCode(locale);
  const key = isDiscoveryMessageKey(messageKey)
    ? messageKey
    : EMPTY_STATE_FALLBACK_KEY;
  const heading = getDiscoveryMessage(code, EMPTY_STATE_HEADING_KEY);
  const message = getDiscoveryMessage(code, key);
  return {
    kind: 'empty-state',
    locale: code,
    direction: getDirection(code),
    messageKey: key,
    headingKey: EMPTY_STATE_HEADING_KEY,
    heading,
    message,
    informative: message.trim() !== '' && message !== heading,
  };
}

/**
 * Pure component-style entry point with the same signature as the React
 * component: returns the empty-state model for the given locale and key.
 */
export function EmptyState(
  locale: unknown,
  messageKey: DiscoveryMessageKey,
): EmptyStateModel {
  return buildEmptyState(locale, messageKey);
}
