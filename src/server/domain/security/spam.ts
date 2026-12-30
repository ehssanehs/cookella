/**
 * Content spam heuristics and quarantine gate for Cookella.
 *
 * Flagged content is never silently dropped: when any heuristic fires, the
 * item is written to the moderation quarantine queue (status `quarantined`)
 * where moderators can read it and approve or reject it. The author's
 * content log is always updated, including for quarantined items, so repeat
 * and velocity checks see every attempt.
 *
 * Three signals are evaluated:
 *
 *  - `link_density`      — too many links, or links making up a large share
 *                          of a short piece of text.
 *  - `repeat_submission` — the same normalised content (URLs removed,
 *                          punctuation stripped, NFKC + lowercased) posted
 *                          again by the same author within the repeat window.
 *  - `posting_velocity`  — more than the allowed number of items of the same
 *                          type posted by one author inside a short window.
 *
 * The pure `evaluateSpamHeuristics` function contains all rules and takes
 * its history explicitly; `SpamGuard` adds the clock, the content log and the
 * quarantine write behind a small `SpamStore` interface (implemented by
 * `ModerationRepository` in `src/server/repositories/moderation.repository.ts`).
 * No network, filesystem or external service is used.
 */
import { createHash } from 'node:crypto';

/* -------------------------------------------------------------------------- */
/* Signals and configuration                                                  */
/* -------------------------------------------------------------------------- */

export const SPAM_SIGNALS = Object.freeze({
  LINK_DENSITY: 'link_density',
  REPEAT_SUBMISSION: 'repeat_submission',
  POSTING_VELOCITY: 'posting_velocity',
} as const);

export type SpamSignal = (typeof SPAM_SIGNALS)[keyof typeof SPAM_SIGNALS];

export const SPAM_SIGNAL_ORDER: readonly SpamSignal[] = Object.freeze([
  SPAM_SIGNALS.LINK_DENSITY,
  SPAM_SIGNALS.REPEAT_SUBMISSION,
  SPAM_SIGNALS.POSTING_VELOCITY,
]);

export interface SpamConfig {
  /** Minimum number of links before link density alone can flag content. */
  minLinksForDensity: number;
  /** Link-to-word ratio at or above which content is considered link spam. */
  maxLinkDensity: number;
  /** Absolute link count that always flags, regardless of density. */
  maxLinks: number;
  /** Window in which identical resubmissions are counted. */
  repeatWindowSeconds: number;
  /** Number of identical prior submissions that triggers a flag (1 = 2nd copy). */
  repeatThreshold: number;
  /** Window in which posting velocity is measured. */
  velocityWindowSeconds: number;
  /** Maximum number of prior submissions of the same type allowed in the window. */
  maxSubmissionsPerWindow: number;
  /** Maximum characters kept in the moderator-visible excerpt. */
  excerptLength: number;
  /** Score weight of each fired signal (clamped to 1 in total). */
  linkDensityWeight: number;
  repeatSubmissionWeight: number;
  postingVelocityWeight: number;
}

export const DEFAULT_SPAM_CONFIG: Readonly<SpamConfig> = Object.freeze({
  minLinksForDensity: 2,
  maxLinkDensity: 0.2,
  maxLinks: 6,
  repeatWindowSeconds: 24 * 60 * 60,
  repeatThreshold: 1,
  velocityWindowSeconds: 10 * 60,
  maxSubmissionsPerWindow: 3,
  excerptLength: 280,
  linkDensityWeight: 0.5,
  repeatSubmissionWeight: 0.6,
  postingVelocityWeight: 0.5,
});

function resolveConfig(overrides?: Partial<SpamConfig>): SpamConfig {
  const config: SpamConfig = { ...DEFAULT_SPAM_CONFIG, ...(overrides ?? {}) };
  const positive: Array<[keyof SpamConfig, number]> = [
    ['minLinksForDensity', config.minLinksForDensity],
    ['maxLinkDensity', config.maxLinkDensity],
    ['maxLinks', config.maxLinks],
    ['repeatWindowSeconds', config.repeatWindowSeconds],
    ['repeatThreshold', config.repeatThreshold],
    ['velocityWindowSeconds', config.velocityWindowSeconds],
    ['maxSubmissionsPerWindow', config.maxSubmissionsPerWindow],
    ['excerptLength', config.excerptLength],
  ];
  for (const [name, value] of positive) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`Spam config ${name} must be a non-negative finite number.`);
    }
  }
  if (config.maxLinkDensity <= 0 || config.maxLinkDensity > 1) {
    throw new RangeError('Spam config maxLinkDensity must be in (0, 1].');
  }
  if (config.excerptLength < 1) {
    throw new RangeError('Spam config excerptLength must be >= 1.');
  }
  return config;
}

/* -------------------------------------------------------------------------- */
/* Link and text statistics                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Matches `http(s)://…`, `www.…` and bare links on common TLDs. The pattern
 * is intentionally conservative: it avoids flagging decimals, abbreviations
 * and ordinary sentences.
 */
const URL_PATTERN =
  /\b(?:https?:\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|info|biz|xyz|shop|link|site|online|io|ly|co|me|ru|ir|app|dev|tv)(?:\/[^\s<>"'`]*)?)/gi;

/** Characters trimmed from the end of a detected link. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"]+$/;

export interface LinkStats {
  linkCount: number;
  wordCount: number;
  /** `linkCount / wordCount` (0 for empty text). */
  linkDensity: number;
  links: string[];
  domains: string[];
}

/** Extracts links from free text, stripping sentence punctuation. */
export function extractLinks(text: string): string[] {
  if (typeof text !== 'string' || text === '') return [];
  const links: string[] = [];
  URL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_PATTERN.exec(text)) !== null) {
    const cleaned = match[0].replace(TRAILING_PUNCTUATION, '');
    if (cleaned !== '') links.push(cleaned);
  }
  return links;
}

/** Counts whitespace-separated words in text. */
export function countWords(text: string): number {
  if (typeof text !== 'string') return 0;
  const trimmed = text.trim();
  if (trimmed === '') return 0;
  return trimmed.split(/\s+/u).length;
}

/** Computes link, word, density and domain statistics for text. */
export function analyzeLinks(text: string): LinkStats {
  const links = extractLinks(text);
  const wordCount = countWords(text);
  const domains = new Set<string>();
  for (const link of links) {
    const withoutScheme = link.replace(/^[a-z]+:\/\//i, '').replace(/^www\./i, '');
    const domain = withoutScheme.split(/[/?#]/)[0]?.toLowerCase();
    if (domain !== undefined && domain !== '') domains.add(domain);
  }
  return {
    linkCount: links.length,
    wordCount,
    linkDensity: wordCount === 0 ? 0 : links.length / wordCount,
    links,
    domains: [...domains],
  };
}

/**
 * Normalises content for duplicate comparison: NFKC, lower-case, links
 * removed (so tracking-URL variations still match), punctuation and control
 * characters turned into spaces, whitespace collapsed. Letters, digits and
 * combining marks from every script (including Persian) are kept.
 */
export function normalizeContentForFingerprint(text: string): string {
  if (typeof text !== 'string') return '';
  let normalized = text.normalize('NFKC').toLowerCase();
  URL_PATTERN.lastIndex = 0;
  normalized = normalized.replace(URL_PATTERN, ' ');
  normalized = normalized.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/gu, ' ');
  normalized = normalized.replace(/[^\p{L}\p{N}\p{M}\s]+/gu, ' ');
  return normalized.replace(/\s+/gu, ' ').trim();
}

/** SHA-256 hex digest of the normalised content. */
export function fingerprintContent(text: string): string {
  return createHash('sha256')
    .update(normalizeContentForFingerprint(text), 'utf8')
    .digest('hex');
}

/* -------------------------------------------------------------------------- */
/* Pure heuristics                                                            */
/* -------------------------------------------------------------------------- */

export interface SpamHeuristicInput {
  authorId: string;
  contentType: string;
  body: string;
  title?: string | null;
  /** Evaluation instant, epoch milliseconds. */
  nowMs: number;
}

export interface SpamHistoryEntry {
  authorId: string;
  contentType: string;
  contentId: string;
  fingerprint: string;
  createdAtMs: number;
}

export interface SpamSignalHit {
  signal: SpamSignal;
  weight: number;
  reason: string;
  details: Record<string, number | string>;
}

export interface SpamAssessment {
  flagged: boolean;
  score: number;
  signals: SpamSignalHit[];
  reasons: string[];
  fingerprint: string;
  linkCount: number;
  linkDensity: number;
  wordCount: number;
  /** Prior identical submissions by this author inside the repeat window. */
  repeatCount: number;
  /** Prior submissions of this type by this author inside the velocity window. */
  velocityCount: number;
  config: SpamConfig;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Applies every spam heuristic to one candidate piece of content.
 *
 * `history` is the author's prior content (the candidate itself is not in
 * it). Entries in the future relative to `nowMs` are ignored. The function
 * is pure and deterministic.
 */
export function evaluateSpamHeuristics(
  input: SpamHeuristicInput,
  history: readonly SpamHistoryEntry[],
  overrides?: Partial<SpamConfig>,
): SpamAssessment {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('Spam heuristic input must be an object.');
  }
  if (typeof input.body !== 'string') {
    throw new TypeError('Spam heuristic input body must be a string.');
  }
  if (!Number.isFinite(input.nowMs)) {
    throw new RangeError('Spam heuristic input nowMs must be a finite number.');
  }
  const config = resolveConfig(overrides);
  const linkStats = analyzeLinks(input.body);
  const fingerprint = fingerprintContent(input.body);
  const nowMs = input.nowMs;

  const signals: SpamSignalHit[] = [];

  /* --- link density ------------------------------------------------------ */
  const densityExceeded =
    linkStats.linkCount >= config.minLinksForDensity &&
    linkStats.linkDensity >= config.maxLinkDensity;
  const absoluteExceeded = linkStats.linkCount >= config.maxLinks;
  if (densityExceeded || absoluteExceeded) {
    const density = round3(linkStats.linkDensity);
    const reason = absoluteExceeded
      ? `Contains ${linkStats.linkCount} links (limit ${config.maxLinks}).`
      : `Contains ${linkStats.linkCount} links in ${linkStats.wordCount} words ` +
        `(link density ${density} exceeds ${config.maxLinkDensity}).`;
    signals.push({
      signal: SPAM_SIGNALS.LINK_DENSITY,
      weight: config.linkDensityWeight,
      reason,
      details: {
        linkCount: linkStats.linkCount,
        wordCount: linkStats.wordCount,
        linkDensity: density,
        maxLinkDensity: config.maxLinkDensity,
        distinctDomains: linkStats.domains.length,
      },
    });
  }

  /* --- repeat submission -------------------------------------------------- */
  const repeatWindowMs = config.repeatWindowSeconds * 1000;
  const velocityWindowMs = config.velocityWindowSeconds * 1000;
  let repeatCount = 0;
  let velocityCount = 0;
  for (const entry of history) {
    if (entry === null || typeof entry !== 'object') continue;
    if (entry.authorId !== input.authorId) continue;
    if (entry.contentType !== input.contentType) continue;
    if (!Number.isFinite(entry.createdAtMs)) continue;
    const age = nowMs - entry.createdAtMs;
    if (age < 0) continue;
    if (age <= velocityWindowMs) velocityCount += 1;
    if (age <= repeatWindowMs && entry.fingerprint === fingerprint) repeatCount += 1;
  }

  if (repeatCount >= config.repeatThreshold) {
    const reason =
      `Identical content has already been submitted ${repeatCount} ` +
      `time${repeatCount === 1 ? '' : 's'} within ${config.repeatWindowSeconds} seconds.`;
    signals.push({
      signal: SPAM_SIGNALS.REPEAT_SUBMISSION,
      weight: config.repeatSubmissionWeight,
      reason,
      details: {
        repeatCount,
        repeatThreshold: config.repeatThreshold,
        repeatWindowSeconds: config.repeatWindowSeconds,
        fingerprint,
      },
    });
  }

  /* --- posting velocity --------------------------------------------------- */
  if (velocityCount >= config.maxSubmissionsPerWindow) {
    const reason =
      `${velocityCount + 1} submissions in ${config.velocityWindowSeconds} seconds ` +
      `exceeds the limit of ${config.maxSubmissionsPerWindow}.`;
    signals.push({
      signal: SPAM_SIGNALS.POSTING_VELOCITY,
      weight: config.postingVelocityWeight,
      reason,
      details: {
        priorSubmissionsInWindow: velocityCount,
        maxSubmissionsPerWindow: config.maxSubmissionsPerWindow,
        velocityWindowSeconds: config.velocityWindowSeconds,
      },
    });
  }

  const rawScore = signals.reduce((total, hit) => total + hit.weight, 0);
  const score = round3(Math.min(1, rawScore));

  return {
    flagged: signals.length > 0,
    score,
    signals,
    reasons: signals.map((hit) => hit.reason),
    fingerprint,
    linkCount: linkStats.linkCount,
    linkDensity: round3(linkStats.linkDensity),
    wordCount: linkStats.wordCount,
    repeatCount,
    velocityCount,
    config,
  };
}

/* -------------------------------------------------------------------------- */
/* Quarantine records and store contract                                      */
/* -------------------------------------------------------------------------- */

export const QUARANTINE_STATUSES = Object.freeze([
  'quarantined',
  'approved',
  'rejected',
] as const);

export type QuarantineStatus = (typeof QUARANTINE_STATUSES)[number];

/** A flagged item awaiting (or having received) moderator review. */
export interface QuarantineRecord {
  id: string;
  contentType: string;
  contentId: string;
  authorId: string;
  /** Collapsed, truncated copy of the content for the moderator queue. */
  contentExcerpt: string;
  contentFingerprint: string;
  reasons: string[];
  signals: SpamSignalHit[];
  score: number;
  status: QuarantineStatus;
  createdAt: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
  reviewNote: string | null;
}

/** Row appended to the per-author content log for every submission. */
export interface SpamContentLogEntry {
  authorId: string;
  contentType: string;
  contentId: string;
  fingerprint: string;
  linkCount: number;
  createdAt: string;
}

export interface StoredSpamContentEntry extends SpamContentLogEntry {
  id: number;
}

/** Persistence contract used by `SpamGuard`. */
export interface SpamStore {
  recordContent(entry: SpamContentLogEntry): void;
  listContentSince(authorId: string, sinceIso: string): StoredSpamContentEntry[];
  insertQuarantine(record: QuarantineRecord): void;
}

/* -------------------------------------------------------------------------- */
/* Guard                                                                      */
/* -------------------------------------------------------------------------- */

export interface SpamCheckInput {
  authorId: string;
  contentType: string;
  contentId: string;
  body: string;
  title?: string | null;
}

export interface SpamDecision {
  action: 'allow' | 'quarantine';
  assessment: SpamAssessment;
  quarantine: QuarantineRecord | null;
  logEntry: SpamContentLogEntry;
}

export interface SpamGuardOptions {
  /** Injectable clock in epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  config?: Partial<SpamConfig>;
  idFactory?: () => string;
}

/** Collapses whitespace and truncates for the moderator queue. */
export function makeContentExcerpt(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim();
  if (maxLength <= 0) return '';
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 1)}…`;
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  return value;
}

let fallbackIdCounter = 0;

function defaultIdFactory(): string {
  fallbackIdCounter += 1;
  return `quarantine-${Date.now().toString(36)}-${fallbackIdCounter.toString(36)}`;
}

/**
 * Gate that evaluates heuristics against the persisted history and routes
 * flagged content into the moderator quarantine queue.
 *
 * Call `inspect` once per user submission/comment/update. The content log is
 * written for every call, and a quarantine record is inserted exactly when
 * the assessment is flagged — the item is held for review, never discarded.
 */
export class SpamGuard {
  private readonly store: SpamStore;
  private readonly now: () => number;
  private readonly config: SpamConfig;
  private readonly idFactory: () => string;

  constructor(store: SpamStore, options: SpamGuardOptions = {}) {
    if (
      store === null ||
      typeof store !== 'object' ||
      typeof store.recordContent !== 'function' ||
      typeof store.listContentSince !== 'function' ||
      typeof store.insertQuarantine !== 'function'
    ) {
      throw new TypeError(
        'SpamGuard requires a store with recordContent, listContentSince and insertQuarantine.',
      );
    }
    this.store = store;
    this.now = options.now ?? Date.now;
    this.config = resolveConfig(options.config);
    this.idFactory = options.idFactory ?? defaultIdFactory;
  }

  /** Effective configuration (defaults merged with overrides). */
  getConfig(): SpamConfig {
    return { ...this.config };
  }

  /**
   * Evaluates one piece of content, appends it to the author's content log,
   * and quarantines it when flagged.
   */
  inspect(input: SpamCheckInput): SpamDecision {
    const authorId = assertNonEmptyString(input.authorId, 'authorId');
    const contentType = assertNonEmptyString(input.contentType, 'contentType');
    const contentId = assertNonEmptyString(input.contentId, 'contentId');
    const body = assertNonEmptyString(input.body, 'body');
    const title = typeof input.title === 'string' ? input.title : null;

    const nowMs = this.now();
    if (!Number.isFinite(nowMs)) {
      throw new RangeError('Clock must return a finite epoch-millisecond number.');
    }
    const createdAt = new Date(nowMs).toISOString();

    const spanSeconds = Math.max(
      this.config.repeatWindowSeconds,
      this.config.velocityWindowSeconds,
    );
    const sinceIso = new Date(nowMs - spanSeconds * 1000).toISOString();
    const stored = this.store.listContentSince(authorId, sinceIso);
    const history: SpamHistoryEntry[] = stored.map((entry) => ({
      authorId: entry.authorId,
      contentType: entry.contentType,
      contentId: entry.contentId,
      fingerprint: entry.fingerprint,
      createdAtMs: Date.parse(entry.createdAt),
    }));

    const assessment = evaluateSpamHeuristics(
      { authorId, contentType, body, title, nowMs },
      history,
      this.config,
    );

    const logEntry: SpamContentLogEntry = {
      authorId,
      contentType,
      contentId,
      fingerprint: assessment.fingerprint,
      linkCount: assessment.linkCount,
      createdAt,
    };
    this.store.recordContent(logEntry);

    if (!assessment.flagged) {
      return { action: 'allow', assessment, quarantine: null, logEntry };
    }

    const sourceText = title !== null && title.trim() !== '' ? `${title}\n${body}` : body;
    const record: QuarantineRecord = {
      id: this.idFactory(),
      contentType,
      contentId,
      authorId,
      contentExcerpt: makeContentExcerpt(sourceText, this.config.excerptLength),
      contentFingerprint: assessment.fingerprint,
      reasons: [...assessment.reasons],
      signals: assessment.signals.map((hit) => ({ ...hit, details: { ...hit.details } })),
      score: assessment.score,
      status: 'quarantined',
      createdAt,
      reviewedAt: null,
      reviewedBy: null,
      reviewNote: null,
    };
    this.store.insertQuarantine(record);

    return { action: 'quarantine', assessment, quarantine: record, logEntry };
  }
}
