import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  DEFAULT_SPAM_CONFIG,
  SPAM_SIGNALS,
  SpamGuard,
  analyzeLinks,
  countWords,
  evaluateSpamHeuristics,
  extractLinks,
  fingerprintContent,
  makeContentExcerpt,
  normalizeContentForFingerprint,
} from '../src/server/domain/security/spam.ts';
import {
  MODERATION_DDL,
  MODERATION_QUARANTINE_TABLE,
  ModerationError,
  ModerationRepository,
  SPAM_CONTENT_LOG_TABLE,
  isModerationError,
} from '../src/server/repositories/moderation.repository.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const BASE_MS = Date.parse('2026-12-29T10:00:00.000Z');

function makeStack({ start = BASE_MS, config, idPrefix = 'q' } = {}) {
  const db = new DatabaseSync(':memory:');
  let current = start;
  let idSeq = 0;
  const now = () => current;
  const repo = new ModerationRepository(db, { now });
  const guard = new SpamGuard(repo, {
    now,
    config,
    idFactory: () => `${idPrefix}-${(idSeq += 1)}`,
  });
  return {
    db,
    repo,
    guard,
    nowMs: () => current,
    iso: () => new Date(current).toISOString(),
    advance(ms) {
      current += ms;
    },
  };
}

function expectModerationError(fn, code) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ModerationError, `expected ModerationError, got ${caught}`);
  assert.equal(isModerationError(caught), true);
  assert.equal(caught.code, code);
  return caught;
}

const LINK_SPAM = 'Huge sale https://shop.example https://deals.example https://free.example now';
const CLEAN_LONG =
  'A patient home cook simmers onions slowly until sweet, adds lentils and water, ' +
  'then seasons gently and serves the soup with flatbread and fresh herbs at the table.';

function logAt(overrides = {}) {
  return {
    authorId: 'author-1',
    contentType: 'comment',
    contentId: 'c-1',
    fingerprint: fingerprintContent(CLEAN_LONG),
    createdAtMs: BASE_MS - 1000,
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Link and text analysis                                                     */
/* -------------------------------------------------------------------------- */

test('extractLinks finds scheme, www and bare links and strips sentence punctuation', () => {
  const text = 'Check https://spam.example/deal, www.buy-now.example and bit.ly/abc!';
  assert.deepEqual(extractLinks(text), [
    'https://spam.example/deal',
    'www.buy-now.example',
    'bit.ly/abc',
  ]);
  assert.deepEqual(extractLinks('no links here, just 3.14 and e.g. text'), []);
  assert.deepEqual(extractLinks(''), []);
});

test('analyzeLinks reports link count, words, density and distinct domains', () => {
  const stats = analyzeLinks('Check https://spam.example/deal, www.buy-now.example and bit.ly/abc!');
  assert.equal(stats.linkCount, 3);
  assert.equal(stats.wordCount, 5);
  assert.ok(Math.abs(stats.linkDensity - 0.6) < 1e-12);
  assert.deepEqual(stats.domains, ['spam.example', 'buy-now.example', 'bit.ly']);

  const empty = analyzeLinks('');
  assert.equal(empty.linkCount, 0);
  assert.equal(empty.wordCount, 0);
  assert.equal(empty.linkDensity, 0);

  // Repeated links to the same domain still count as separate links.
  const repeated = analyzeLinks('https://a.example/x https://a.example/y');
  assert.equal(repeated.linkCount, 2);
  assert.equal(repeated.domains.length, 1);
  assert.equal(countWords('  one   two\tthree\n'), 3);
});

test('content normalisation strips links, punctuation and case while preserving Persian', () => {
  assert.equal(
    normalizeContentForFingerprint('Buy NOW at https://a.example/x!!!'),
    normalizeContentForFingerprint('buy now at https://b.example/y'),
  );
  assert.equal(
    normalizeContentForFingerprint('سلام، دنیا!'),
    normalizeContentForFingerprint('سلام دنیا'),
  );
  assert.notEqual(
    normalizeContentForFingerprint('سلام دنیا'),
    normalizeContentForFingerprint('خداحافظ دنیا'),
  );
  // Persian text is not reduced to an empty string.
  assert.ok(normalizeContentForFingerprint('خورشت قیمه با برنج').includes('قیمه'));

  const a = fingerprintContent('Same content, different punctuation!');
  const b = fingerprintContent('same content different punctuation');
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, fingerprintContent('same content with an extra word'));
});

/* -------------------------------------------------------------------------- */
/* Pure heuristics                                                            */
/* -------------------------------------------------------------------------- */

test('clean content is not flagged and has an empty score', () => {
  const assessment = evaluateSpamHeuristics(
    { authorId: 'author-1', contentType: 'comment', body: CLEAN_LONG, nowMs: BASE_MS },
    [],
  );
  assert.equal(assessment.flagged, false);
  assert.equal(assessment.score, 0);
  assert.deepEqual(assessment.signals, []);
  assert.deepEqual(assessment.reasons, []);
  assert.equal(assessment.linkCount, 0);
  assert.equal(assessment.linkDensity, 0);
  assert.equal(assessment.repeatCount, 0);
  assert.equal(assessment.velocityCount, 0);
  assert.equal(assessment.fingerprint, fingerprintContent(CLEAN_LONG));
});

test('high link density flags content through the link_density signal', () => {
  const assessment = evaluateSpamHeuristics(
    { authorId: 'author-1', contentType: 'comment', body: LINK_SPAM, nowMs: BASE_MS },
    [],
  );
  assert.equal(assessment.flagged, true);
  assert.equal(assessment.signals.length, 1);
  const hit = assessment.signals[0];
  assert.equal(hit.signal, SPAM_SIGNALS.LINK_DENSITY);
  assert.equal(hit.details.linkCount, 3);
  assert.equal(hit.details.wordCount, 6);
  assert.ok(assessment.linkDensity >= DEFAULT_SPAM_CONFIG.maxLinkDensity);
  assert.match(assessment.reasons[0], /links/i);
  assert.ok(assessment.score > 0 && assessment.score <= 1);
});

test('an absolute number of links flags even when the text is long', () => {
  const links = Array.from({ length: DEFAULT_SPAM_CONFIG.maxLinks }, (_, i) => `https://s${i}.example`).join(' ');
  const filler = Array.from({ length: 120 }, () => 'word').join(' ');
  const body = `${links} ${filler}`;
  const assessment = evaluateSpamHeuristics(
    { authorId: 'author-1', contentType: 'submission', body, nowMs: BASE_MS },
    [],
  );
  assert.equal(assessment.flagged, true);
  assert.equal(assessment.signals[0].signal, SPAM_SIGNALS.LINK_DENSITY);
  assert.ok(assessment.linkDensity < DEFAULT_SPAM_CONFIG.maxLinkDensity);
  assert.match(assessment.reasons[0], /Contains 6 links/);
});

test('ordinary content with one or two links is not flagged for link density', () => {
  const one = evaluateSpamHeuristics(
    {
      authorId: 'author-1',
      contentType: 'submission',
      body: `Source https://example.org/original ${Array.from({ length: 20 }, () => 'word').join(' ')}`,
      nowMs: BASE_MS,
    },
    [],
  );
  assert.equal(one.flagged, false);

  const two = evaluateSpamHeuristics(
    {
      authorId: 'author-1',
      contentType: 'submission',
      body: `https://a.example https://b.example ${Array.from({ length: 20 }, () => 'word').join(' ')}`,
      nowMs: BASE_MS,
    },
    [],
  );
  assert.equal(two.flagged, false);
});

test('repeat_submission flags identical prior content by the same author in the window', () => {
  const fingerprint = fingerprintContent(CLEAN_LONG);
  const history = [logAt({ fingerprint, createdAtMs: BASE_MS - 60_000 })];

  const repeated = evaluateSpamHeuristics(
    { authorId: 'author-1', contentType: 'comment', body: CLEAN_LONG, nowMs: BASE_MS },
    history,
  );
  assert.equal(repeated.flagged, true);
  assert.equal(repeated.repeatCount, 1);
  assert.equal(repeated.velocityCount, 1);
  assert.deepEqual(
    repeated.signals.map((hit) => hit.signal),
    [SPAM_SIGNALS.REPEAT_SUBMISSION],
  );
  assert.match(repeated.reasons[0], /Identical content/);

  // Slight punctuation and casing changes do not evade detection.
  const variant = evaluateSpamHeuristics(
    {
      authorId: 'author-1',
      contentType: 'comment',
      body: `A patient home cook simmers onions slowly until sweet, adds lentils and water, then seasons gently and serves the soup with flatbread and fresh herbs at the table!!!`,
      nowMs: BASE_MS,
    },
    history,
  );
  assert.equal(variant.flagged, true);
  assert.equal(variant.signals[0].signal, SPAM_SIGNALS.REPEAT_SUBMISSION);

  // Another author, another content type, or outside the window is not a repeat.
  assert.equal(
    evaluateSpamHeuristics(
      { authorId: 'author-2', contentType: 'comment', body: CLEAN_LONG, nowMs: BASE_MS },
      history,
    ).repeatCount,
    0,
  );
  assert.equal(
    evaluateSpamHeuristics(
      { authorId: 'author-1', contentType: 'submission', body: CLEAN_LONG, nowMs: BASE_MS },
      history,
    ).repeatCount,
    0,
  );
  const older = evaluateSpamHeuristics(
    {
      authorId: 'author-1',
      contentType: 'comment',
      body: CLEAN_LONG,
      nowMs: BASE_MS + DEFAULT_SPAM_CONFIG.repeatWindowSeconds * 1000 + 1,
    },
    history,
  );
  assert.equal(older.repeatCount, 0);
  assert.equal(older.velocityCount, 0);
  assert.equal(older.flagged, false);
});

test('posting_velocity flags once prior submissions in the window reach the limit', () => {
  const history = [
    logAt({ contentId: 'c-1', fingerprint: fingerprintContent('first distinct message'), createdAtMs: BASE_MS - 300_000 }),
    logAt({ contentId: 'c-2', fingerprint: fingerprintContent('second distinct message'), createdAtMs: BASE_MS - 200_000 }),
    logAt({ contentId: 'c-3', fingerprint: fingerprintContent('third distinct message'), createdAtMs: BASE_MS - 100_000 }),
  ];

  const fourth = evaluateSpamHeuristics(
    { authorId: 'author-1', contentType: 'comment', body: 'fourth distinct message', nowMs: BASE_MS },
    history,
  );
  assert.equal(fourth.velocityCount, 3);
  assert.equal(fourth.flagged, true);
  assert.deepEqual(
    fourth.signals.map((hit) => hit.signal),
    [SPAM_SIGNALS.POSTING_VELOCITY],
  );
  assert.equal(fourth.signals[0].details.priorSubmissionsInWindow, 3);
  assert.match(fourth.reasons[0], /4 submissions/);

  // Only two priors: not flagged.
  const third = evaluateSpamHeuristics(
    { authorId: 'author-1', contentType: 'comment', body: 'another message', nowMs: BASE_MS },
    history.slice(0, 2),
  );
  assert.equal(third.velocityCount, 2);
  assert.equal(third.flagged, false);

  // Future-dated entries and other authors/content types are ignored.
  const ignored = evaluateSpamHeuristics(
    { authorId: 'author-1', contentType: 'comment', body: 'fresh message', nowMs: BASE_MS },
    [
      ...history.map((entry) => ({ ...entry, createdAtMs: BASE_MS + 1000 })),
      ...history.map((entry) => ({ ...entry, authorId: 'someone-else' })),
      ...history.map((entry) => ({ ...entry, contentType: 'submission' })),
    ],
  );
  assert.equal(ignored.velocityCount, 0);
  assert.equal(ignored.flagged, false);
});

test('multiple signals combine into one capped score, and thresholds are configurable', () => {
  const fingerprint = fingerprintContent(LINK_SPAM);
  const history = [
    logAt({ contentId: 'c-1', fingerprint, createdAtMs: BASE_MS - 30_000 }),
    logAt({ contentId: 'c-2', fingerprint, createdAtMs: BASE_MS - 20_000 }),
    logAt({ contentId: 'c-3', fingerprint, createdAtMs: BASE_MS - 10_000 }),
  ];
  const assessment = evaluateSpamHeuristics(
    { authorId: 'author-1', contentType: 'comment', body: LINK_SPAM, nowMs: BASE_MS },
    history,
  );
  assert.equal(assessment.flagged, true);
  assert.deepEqual(
    assessment.signals.map((hit) => hit.signal),
    [SPAM_SIGNALS.LINK_DENSITY, SPAM_SIGNALS.REPEAT_SUBMISSION, SPAM_SIGNALS.POSTING_VELOCITY],
  );
  assert.equal(assessment.score, 1);
  assert.equal(assessment.repeatCount, 3);
  assert.equal(assessment.velocityCount, 3);

  const relaxed = evaluateSpamHeuristics(
    { authorId: 'author-1', contentType: 'comment', body: LINK_SPAM, nowMs: BASE_MS },
    history,
    {
      maxLinkDensity: 0.95,
      maxLinks: 50,
      repeatThreshold: 10,
      maxSubmissionsPerWindow: 50,
    },
  );
  assert.equal(relaxed.flagged, false);
  assert.equal(relaxed.signals.length, 0);
  assert.equal(relaxed.score, 0);

  assert.throws(() => evaluateSpamHeuristics({ body: 42, nowMs: BASE_MS }, []), TypeError);
  assert.throws(
    () => evaluateSpamHeuristics({ body: 'x', nowMs: BASE_MS }, [], { maxLinkDensity: 0 }),
    RangeError,
  );
});

test('makeContentExcerpt collapses whitespace and truncates with an ellipsis', () => {
  assert.equal(makeContentExcerpt('  a\n\n b\t c  ', 50), 'a b c');
  const long = 'x'.repeat(100);
  const excerpt = makeContentExcerpt(long, 40);
  assert.equal(excerpt.length, 40);
  assert.equal(excerpt.endsWith('…'), true);
  assert.equal(makeContentExcerpt(long, 1), '…');
});

/* -------------------------------------------------------------------------- */
/* SpamGuard and quarantine persistence                                       */
/* -------------------------------------------------------------------------- */

test('clean content is allowed, logged, and not quarantined', () => {
  const stack = makeStack();
  const decision = stack.guard.inspect({
    authorId: 'author-1',
    contentType: 'comment',
    contentId: 'comment-1',
    body: CLEAN_LONG,
  });
  assert.equal(decision.action, 'allow');
  assert.equal(decision.quarantine, null);
  assert.equal(decision.assessment.flagged, false);
  assert.equal(decision.logEntry.contentId, 'comment-1');
  assert.equal(decision.logEntry.createdAt, stack.iso());
  assert.equal(decision.logEntry.fingerprint, fingerprintContent(CLEAN_LONG));

  assert.equal(stack.repo.listForModerators().total, 0);
  assert.deepEqual(stack.repo.countByStatus(), { quarantined: 0, approved: 0, rejected: 0 });
  const log = stack.repo.listContentSince('author-1', '2000-01-01T00:00:00.000Z');
  assert.equal(log.length, 1);
  assert.equal(log[0].contentId, 'comment-1');
  stack.db.close();
});

test('link spam is quarantined and stays visible to moderators rather than being dropped', () => {
  const stack = makeStack();
  const decision = stack.guard.inspect({
    authorId: 'author-1',
    contentType: 'comment',
    contentId: 'comment-spam',
    body: LINK_SPAM,
  });

  assert.equal(decision.action, 'quarantine');
  assert.equal(decision.assessment.flagged, true);
  assert.ok(decision.quarantine);
  assert.equal(decision.quarantine.id, 'q-1');
  assert.equal(decision.quarantine.status, 'quarantined');
  assert.equal(decision.quarantine.contentType, 'comment');
  assert.equal(decision.quarantine.contentId, 'comment-spam');
  assert.equal(decision.quarantine.authorId, 'author-1');
  assert.equal(decision.quarantine.contentExcerpt, LINK_SPAM);
  assert.equal(decision.quarantine.contentFingerprint, fingerprintContent(LINK_SPAM));
  assert.equal(decision.quarantine.reasons.length, 1);
  assert.equal(decision.quarantine.signals[0].signal, SPAM_SIGNALS.LINK_DENSITY);
  assert.equal(decision.quarantine.reviewedBy, null);
  assert.equal(decision.quarantine.createdAt, stack.iso());

  // The moderator queue shows the flagged item with enough context to judge it.
  const queue = stack.repo.listForModerators();
  assert.equal(queue.status, 'quarantined');
  assert.equal(queue.total, 1);
  assert.equal(queue.items.length, 1);
  const item = queue.items[0];
  assert.equal(item.id, 'q-1');
  assert.equal(item.contentExcerpt, LINK_SPAM);
  assert.equal(item.authorId, 'author-1');
  assert.ok(item.reasons[0].length > 0);
  assert.ok(item.score > 0);

  // Still present with status 'all' and by direct lookup: never silently dropped.
  assert.equal(stack.repo.listForModerators({ status: 'all' }).total, 1);
  assert.deepEqual(stack.repo.findById('q-1'), item);
  assert.deepEqual(stack.repo.countByStatus(), { quarantined: 1, approved: 0, rejected: 0 });

  // The content log also recorded the flagged submission for future heuristics.
  assert.equal(
    stack.repo.listContentSince('author-1', '2000-01-01T00:00:00.000Z').length,
    1,
  );
  stack.db.close();
});

test('quarantine excerpts include the title, preserve Persian text and honour the length limit', () => {
  const stack = makeStack({ config: { excerptLength: 40 } });
  const longBody = `عنوان کوتاه ${LINK_SPAM} plus extra words that should be truncated`;
  const decision = stack.guard.inspect({
    authorId: 'author-fa',
    contentType: 'submission',
    contentId: 'sub-fa',
    title: 'عنوان',
    body: longBody,
  });
  assert.equal(decision.action, 'quarantine');
  const excerpt = decision.quarantine.contentExcerpt;
  assert.ok(excerpt.length <= 40);
  assert.equal(excerpt.endsWith('…'), true);
  assert.ok(excerpt.includes('عنوان'), 'Persian title must survive in the excerpt');

  // The stored excerpt round-trips through SQLite unchanged.
  const stored = stack.repo.findById(decision.quarantine.id);
  assert.equal(stored.contentExcerpt, excerpt);
  assert.deepEqual(stored.reasons, decision.quarantine.reasons);
  stack.db.close();
});

test('identical repeat submissions by one author are quarantined on the second copy', () => {
  const stack = makeStack();
  const first = stack.guard.inspect({
    authorId: 'author-1',
    contentType: 'submission',
    contentId: 'sub-1',
    body: CLEAN_LONG,
  });
  assert.equal(first.action, 'allow');

  const second = stack.guard.inspect({
    authorId: 'author-1',
    contentType: 'submission',
    contentId: 'sub-2',
    body: `  ${CLEAN_LONG.toUpperCase()}!! `,
  });
  assert.equal(second.action, 'quarantine');
  assert.deepEqual(
    second.assessment.signals.map((hit) => hit.signal),
    [SPAM_SIGNALS.REPEAT_SUBMISSION],
  );
  assert.equal(second.quarantine.contentId, 'sub-2');
  assert.equal(stack.repo.listForModerators().total, 1);

  // A different author posting the same text is not flagged.
  const otherAuthor = stack.guard.inspect({
    authorId: 'author-2',
    contentType: 'submission',
    contentId: 'sub-3',
    body: CLEAN_LONG,
  });
  assert.equal(otherAuthor.action, 'allow');
  stack.db.close();
});

test('rapid posting velocity is quarantined even when every submission is different', () => {
  const stack = makeStack();
  const actions = [];
  for (let i = 1; i <= 4; i += 1) {
    stack.advance(30_000);
    const decision = stack.guard.inspect({
      authorId: 'author-velocity',
      contentType: 'submission',
      contentId: `sub-v${i}`,
      body: `Unique family recipe number ${i} with a slow braise, warm spices and a fresh herb finish.`,
    });
    actions.push(decision.action);
    if (i === 4) {
      assert.deepEqual(
        decision.assessment.signals.map((hit) => hit.signal),
        [SPAM_SIGNALS.POSTING_VELOCITY],
      );
      assert.equal(decision.quarantine.contentId, 'sub-v4');
    }
  }
  assert.deepEqual(actions, ['allow', 'allow', 'allow', 'quarantine']);

  const queue = stack.repo.listForModerators();
  assert.equal(queue.total, 1);
  assert.equal(queue.items[0].contentId, 'sub-v4');
  assert.equal(queue.items[0].contentType, 'submission');

  // Once the velocity window has passed, another distinct submission is fine.
  stack.advance(DEFAULT_SPAM_CONFIG.velocityWindowSeconds * 1000 + 1000);
  const later = stack.guard.inspect({
    authorId: 'author-velocity',
    contentType: 'submission',
    contentId: 'sub-v5',
    body: 'A completely new seasonal salad with cucumber, mint and toasted walnuts.',
  });
  assert.equal(later.action, 'allow');
  assert.equal(stack.repo.listForModerators().total, 1);
  stack.db.close();
});

test('SpamGuard validates input and its store', () => {
  const stack = makeStack();
  assert.throws(() => new SpamGuard(null), TypeError);
  assert.throws(() => new SpamGuard({}), TypeError);
  assert.throws(
    () => stack.guard.inspect({ authorId: '', contentType: 'comment', contentId: 'c', body: 'x' }),
    TypeError,
  );
  assert.throws(
    () => stack.guard.inspect({ authorId: 'a', contentType: 'comment', contentId: 'c', body: '   ' }),
    TypeError,
  );
  assert.throws(
    () => stack.guard.inspect({ authorId: 'a', contentType: '', contentId: 'c', body: 'x' }),
    TypeError,
  );
  assert.throws(
    () => stack.guard.inspect({ authorId: 'a', contentType: 'comment', contentId: '', body: 'x' }),
    TypeError,
  );
  assert.equal(stack.guard.getConfig().maxSubmissionsPerWindow, DEFAULT_SPAM_CONFIG.maxSubmissionsPerWindow);
  stack.db.close();
});

test('quarantine and content log persist across a database reopen', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cookella-moderation-'));
  const file = path.join(dir, 'moderation.db');
  try {
    const db1 = new DatabaseSync(file);
    const repo1 = new ModerationRepository(db1, { now: () => BASE_MS });
    const guard1 = new SpamGuard(repo1, { now: () => BASE_MS, idFactory: () => 'persist-1' });
    const decision = guard1.inspect({
      authorId: 'author-file',
      contentType: 'comment',
      contentId: 'c-file',
      body: LINK_SPAM,
    });
    assert.equal(decision.action, 'quarantine');
    db1.close();

    const db2 = new DatabaseSync(file);
    const repo2 = new ModerationRepository(db2);
    const queue = repo2.listForModerators();
    assert.equal(queue.total, 1);
    assert.equal(queue.items[0].id, 'persist-1');
    assert.equal(queue.items[0].contentExcerpt, LINK_SPAM);
    assert.equal(queue.items[0].authorId, 'author-file');
    assert.equal(repo2.listContentSince('author-file', '2000-01-01T00:00:00.000Z').length, 1);
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* Moderator review workflow                                                  */
/* -------------------------------------------------------------------------- */

test('moderators can approve or reject quarantined items, and decisions are recorded', () => {
  const stack = makeStack();
  const first = stack.guard.inspect({
    authorId: 'author-1',
    contentType: 'comment',
    contentId: 'c-approve',
    body: LINK_SPAM,
  });
  const second = stack.guard.inspect({
    authorId: 'author-2',
    contentType: 'comment',
    contentId: 'c-reject',
    body: 'Cheap watches https://watch.example https://offer.example https://now.example buy',
  });
  assert.equal(first.action, 'quarantine');
  assert.equal(second.action, 'quarantine');
  assert.equal(stack.repo.listForModerators().total, 2);

  stack.advance(60_000);
  const approved = stack.repo.reviewQuarantine('q-1', {
    action: 'approve',
    moderatorId: 'mod-1',
    note: '  Verified source in profile  ',
  });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.reviewedBy, 'mod-1');
  assert.equal(approved.reviewedAt, stack.iso());
  assert.equal(approved.reviewNote, 'Verified source in profile');
  assert.equal(approved.contentExcerpt, LINK_SPAM); // record kept, not deleted

  stack.advance(60_000);
  const rejected = stack.repo.reviewQuarantine('q-2', {
    action: 'reject',
    moderatorId: 'mod-2',
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reviewedBy, 'mod-2');
  assert.equal(rejected.reviewNote, null);

  // Pending queue is now empty; reviewed items remain queryable.
  assert.equal(stack.repo.listForModerators().total, 0);
  assert.equal(stack.repo.listForModerators({ status: 'approved' }).total, 1);
  assert.equal(stack.repo.listForModerators({ status: 'rejected' }).total, 1);
  assert.equal(stack.repo.listForModerators({ status: 'all' }).total, 2);
  assert.deepEqual(stack.repo.countByStatus(), { quarantined: 0, approved: 1, rejected: 1 });

  // A reviewed item cannot be reviewed again.
  expectModerationError(
    () => stack.repo.reviewQuarantine('q-1', { action: 'reject', moderatorId: 'mod-9' }),
    'QUARANTINE_ALREADY_REVIEWED',
  );
  assert.equal(stack.repo.findById('q-1').status, 'approved');
  assert.equal(stack.repo.findById('q-1').reviewedBy, 'mod-1');
  stack.db.close();
});

test('review rejects unknown ids, invalid actions and missing moderators with typed errors', () => {
  const stack = makeStack();
  stack.guard.inspect({
    authorId: 'author-1',
    contentType: 'comment',
    contentId: 'c-1',
    body: LINK_SPAM,
  });

  expectModerationError(
    () => stack.repo.reviewQuarantine('missing', { action: 'approve', moderatorId: 'mod-1' }),
    'QUARANTINE_NOT_FOUND',
  );
  expectModerationError(
    () => stack.repo.reviewQuarantine('q-1', { action: 'delete', moderatorId: 'mod-1' }),
    'INVALID_REVIEW_ACTION',
  );
  expectModerationError(
    () => stack.repo.reviewQuarantine('q-1', { action: 'approve', moderatorId: '   ' }),
    'MODERATOR_REQUIRED',
  );
  const reviewed = stack.repo.reviewQuarantine('q-1', { action: 'approve', moderatorId: 'mod-1' });
  assert.equal(reviewed.status, 'approved');
  expectModerationError(
    () => stack.repo.reviewQuarantine('q-1', { action: 'approve', moderatorId: 'mod-1' }),
    'QUARANTINE_ALREADY_REVIEWED',
  );
  assert.equal(stack.repo.findById('missing'), null);
  stack.db.close();
});

test('moderator queue supports status, type, author filters, ordering and pagination', () => {
  const stack = makeStack();
  // Two flagged comments by author-A at t0 and t0+1s.
  stack.guard.inspect({
    authorId: 'author-A',
    contentType: 'comment',
    contentId: 'c-A1',
    body: 'First https://a.example https://b.example https://c.example sale',
  });
  stack.advance(1000);
  stack.guard.inspect({
    authorId: 'author-A',
    contentType: 'comment',
    contentId: 'c-A2',
    body: 'Second https://d.example https://e.example https://f.example sale',
  });
  stack.advance(1000);
  // One flagged submission by author-B at t0+2s.
  stack.guard.inspect({
    authorId: 'author-B',
    contentType: 'submission',
    contentId: 's-B1',
    body: 'Recipe https://g.example https://h.example https://i.example promo',
  });
  // A clean comment is not in the queue.
  stack.advance(1000);
  stack.guard.inspect({
    authorId: 'author-A',
    contentType: 'comment',
    contentId: 'c-clean',
    body: CLEAN_LONG,
  });

  assert.equal(stack.repo.listForModerators().total, 3);
  assert.equal(stack.repo.listForModerators({ contentType: 'comment' }).total, 2);
  assert.equal(stack.repo.listForModerators({ contentType: 'submission' }).total, 1);
  assert.equal(stack.repo.listForModerators({ authorId: 'author-A' }).total, 2);
  assert.equal(stack.repo.listForModerators({ authorId: 'author-B' }).total, 1);
  assert.equal(stack.repo.listForModerators({ authorId: 'nobody' }).total, 0);

  const newest = stack.repo.listForModerators({ order: 'newest' });
  assert.deepEqual(newest.items.map((item) => item.contentId), ['s-B1', 'c-A2', 'c-A1']);
  const oldest = stack.repo.listForModerators({ order: 'oldest' });
  assert.deepEqual(oldest.items.map((item) => item.contentId), ['c-A1', 'c-A2', 's-B1']);

  const page1 = stack.repo.listForModerators({ order: 'oldest', limit: 2, offset: 0 });
  const page2 = stack.repo.listForModerators({ order: 'oldest', limit: 2, offset: 2 });
  assert.equal(page1.total, 3);
  assert.equal(page1.items.length, 2);
  assert.equal(page2.total, 3);
  assert.equal(page2.items.length, 1);
  assert.equal(page2.limit, 2);
  assert.equal(page2.offset, 2);
  assert.deepEqual(
    [...page1.items, ...page2.items].map((item) => item.contentId),
    ['c-A1', 'c-A2', 's-B1'],
  );

  // Limits are clamped to a sane maximum and invalid filters are rejected.
  assert.equal(stack.repo.listForModerators({ limit: 10_000 }).limit, 200);
  expectModerationError(
    () => stack.repo.listForModerators({ status: 'bogus' }),
    'INVALID_QUARANTINE_RECORD',
  );
  stack.db.close();
});

test('repository DDL is idempotent and invalid quarantine records are refused', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(MODERATION_DDL);
  const repo = new ModerationRepository(db); // runs DDL again
  const tableNames = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  assert.ok(tableNames.includes(MODERATION_QUARANTINE_TABLE));
  assert.ok(tableNames.includes(SPAM_CONTENT_LOG_TABLE));

  assert.throws(() => repo.insertQuarantine(null), ModerationError);
  assert.throws(
    () =>
      repo.insertQuarantine({
        id: 'bad-1',
        contentType: 'comment',
        contentId: 'c-1',
        authorId: 'a',
        contentExcerpt: 'x',
        contentFingerprint: 'f',
        reasons: 'not-an-array',
        signals: [],
        score: 1,
        status: 'quarantined',
        createdAt: new Date(BASE_MS).toISOString(),
        reviewedAt: null,
        reviewedBy: null,
        reviewNote: null,
      }),
    (error) => isModerationError(error) && error.code === 'INVALID_QUARANTINE_RECORD',
  );
  assert.throws(
    () =>
      repo.insertQuarantine({
        id: 'bad-2',
        contentType: 'comment',
        contentId: 'c-1',
        authorId: 'a',
        contentExcerpt: 'x',
        contentFingerprint: 'f',
        reasons: [],
        signals: [],
        score: 1,
        status: 'unknown',
        createdAt: new Date(BASE_MS).toISOString(),
        reviewedAt: null,
        reviewedBy: null,
        reviewNote: null,
      }),
    (error) => isModerationError(error) && error.code === 'INVALID_QUARANTINE_RECORD',
  );
  assert.throws(
    () => repo.recordContent({ authorId: 'a' }),
    TypeError,
  );
  db.close();
});
