import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  MAX_COMMENT_DEPTH,
  SOCIAL_COMMENTS_TABLE,
  SOCIAL_LIKE_COUNTS_TABLE,
  SOCIAL_LIKES_TABLE,
  SocialError,
  SocialRepository,
  isSocialError,
} from '../src/server/repositories/social.repository.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function makeRepo(options = {}) {
  const db = new DatabaseSync(':memory:');
  let current = new Date('2026-12-29T10:00:00.000Z');
  let nextId = 0;
  const repo = new SocialRepository(db, {
    now: () => new Date(current.getTime()),
    idFactory: () => `comment-${++nextId}`,
    ...options,
  });
  return {
    db,
    repo,
    setNow(iso) {
      current = new Date(iso);
    },
    advance(ms) {
      current = new Date(current.getTime() + ms);
    },
  };
}

function expectSocialError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof SocialError, `expected SocialError, got ${error}`);
    assert.equal(isSocialError(error), true);
    assert.equal(error.code, code);
    return true;
  });
}

/* -------------------------------------------------------------------------- */
/* Likes                                                                      */
/* -------------------------------------------------------------------------- */

test('liking twice is idempotent and persists the like count across repository instances', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  const first = repo.like('recipe', 'recipe-1', 'user-1');
  assert.equal(first.liked, true);
  assert.equal(first.changed, true);
  assert.equal(first.likeCount, 1);

  const second = repo.like('recipe', 'recipe-1', 'user-1');
  assert.equal(second.liked, true);
  assert.equal(second.changed, false);
  assert.equal(second.likeCount, 1);

  // A second user increments the shared counter.
  const third = repo.like('recipe', 'recipe-1', 'user-2');
  assert.equal(third.likeCount, 2);
  assert.equal(repo.isLiked('recipe', 'recipe-1', 'user-1'), true);
  assert.equal(repo.isLiked('recipe', 'recipe-1', 'user-3'), false);

  // Stored like rows are unique per (target, user).
  const likeRows = db
    .prepare(`SELECT COUNT(*) AS count FROM ${SOCIAL_LIKES_TABLE} WHERE target_type = 'recipe' AND target_id = 'recipe-1'`)
    .get();
  assert.equal(Number(likeRows.count), 2);

  // The counter is persisted in its own row, not only derived in memory.
  const countRow = db
    .prepare(`SELECT like_count FROM ${SOCIAL_LIKE_COUNTS_TABLE} WHERE target_type = 'recipe' AND target_id = 'recipe-1'`)
    .get();
  assert.equal(Number(countRow.like_count), 2);

  // A brand new repository over the same database sees the same persisted count.
  const reopened = new SocialRepository(db);
  assert.equal(reopened.getLikeCount('recipe', 'recipe-1'), 2);
  assert.equal(reopened.isLiked('recipe', 'recipe-1', 'user-2'), true);
});

test('unliking decrements once, is idempotent and never goes below zero', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  repo.like('recipe', 'r1', 'u1');
  repo.like('recipe', 'r1', 'u2');
  assert.equal(repo.getLikeCount('recipe', 'r1'), 2);

  const removed = repo.unlike('recipe', 'r1', 'u1');
  assert.equal(removed.liked, false);
  assert.equal(removed.changed, true);
  assert.equal(removed.likeCount, 1);

  // Removing the same like again does not decrement.
  const again = repo.unlike('recipe', 'r1', 'u1');
  assert.equal(again.changed, false);
  assert.equal(again.likeCount, 1);

  // Removing a like that never existed does not decrement either.
  const stranger = repo.unlike('recipe', 'r1', 'u9');
  assert.equal(stranger.changed, false);
  assert.equal(stranger.likeCount, 1);

  const last = repo.unlike('recipe', 'r1', 'u2');
  assert.equal(last.likeCount, 0);

  const extra = repo.unlike('recipe', 'r1', 'u2');
  assert.equal(extra.likeCount, 0);

  // Even if the persisted counter were corrupted to zero while a like row
  // exists, the SQL update clamps at zero rather than going negative.
  db.prepare(
    `UPDATE ${SOCIAL_LIKE_COUNTS_TABLE} SET like_count = 0 WHERE target_type = 'recipe' AND target_id = 'r1'`,
  ).run();
  repo.like('recipe', 'r1', 'u1');
  db.prepare(
    `UPDATE ${SOCIAL_LIKE_COUNTS_TABLE} SET like_count = 0 WHERE target_type = 'recipe' AND target_id = 'r1'`,
  ).run();
  const clamped = repo.unlike('recipe', 'r1', 'u1');
  assert.equal(clamped.likeCount, 0);
});

test('likes are scoped by target type and toggleLike switches state', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  repo.like('recipe', 'shared-id', 'u1');
  repo.like('comment', 'shared-id', 'u1');
  assert.equal(repo.getLikeCount('recipe', 'shared-id'), 1);
  assert.equal(repo.getLikeCount('comment', 'shared-id'), 1);

  const off = repo.toggleLike('recipe', 'shared-id', 'u1');
  assert.equal(off.liked, false);
  assert.equal(off.likeCount, 0);
  assert.equal(repo.getLikeCount('comment', 'shared-id'), 1);

  const on = repo.toggleLike('recipe', 'shared-id', 'u1');
  assert.equal(on.liked, true);
  assert.equal(on.likeCount, 1);

  assert.equal(repo.listLikes('recipe', 'shared-id').length, 1);
  assert.equal(repo.listUserLikes('u1').length, 2);
  assert.equal(repo.listUserLikes('u1', 'comment').length, 1);

  expectSocialError(() => repo.like('user', 'x', 'u1'), 'INVALID_TARGET_TYPE');
  expectSocialError(() => repo.like('recipe', '', 'u1'), 'INVALID_INPUT');
});

/* -------------------------------------------------------------------------- */
/* Comments: threading                                                        */
/* -------------------------------------------------------------------------- */

test('comments support exactly one reply level and deeper nesting is rejected', (t) => {
  const { db, repo, advance } = makeRepo();
  t.after(() => db.close());

  assert.equal(MAX_COMMENT_DEPTH, 1);

  const top = repo.createComment({
    targetType: 'recipe',
    targetId: 'r1',
    userId: 'u1',
    body: '  Great recipe!  ',
  });
  assert.equal(top.body, 'Great recipe!');
  assert.equal(top.parentId, null);
  assert.equal(top.deleted, false);

  advance(1000);
  const reply = repo.createComment({
    targetType: 'recipe',
    targetId: 'r1',
    userId: 'u2',
    body: 'I added saffron.',
    parentId: top.id,
  });
  assert.equal(reply.parentId, top.id);

  // Replying to a reply (depth 2) is rejected.
  expectSocialError(
    () =>
      repo.createComment({
        targetType: 'recipe',
        targetId: 'r1',
        userId: 'u3',
        body: 'Nested too deep',
        parentId: reply.id,
      }),
    'COMMENT_NESTING_TOO_DEEP',
  );

  // Nothing was stored for the rejected comment.
  assert.equal(repo.countComments('recipe', 'r1'), 2);

  // Unknown parent and cross-target parent are rejected.
  expectSocialError(
    () =>
      repo.createComment({
        targetType: 'recipe',
        targetId: 'r1',
        userId: 'u3',
        body: 'Orphan',
        parentId: 'missing',
      }),
    'PARENT_NOT_FOUND',
  );
  expectSocialError(
    () =>
      repo.createComment({
        targetType: 'recipe',
        targetId: 'r2',
        userId: 'u3',
        body: 'Wrong target',
        parentId: top.id,
      }),
    'INVALID_INPUT',
  );

  const threads = repo.listComments('recipe', 'r1');
  assert.equal(threads.length, 1);
  assert.equal(threads[0].id, top.id);
  assert.equal(threads[0].replies.length, 1);
  assert.equal(threads[0].replies[0].id, reply.id);
  assert.equal(threads[0].replies[0].parentId, top.id);
  // Replies expose no nested replies collection at all.
  assert.equal('replies' in threads[0].replies[0], false);
});

/* -------------------------------------------------------------------------- */
/* Comments: edit and delete permissions                                      */
/* -------------------------------------------------------------------------- */

test('authors can edit and delete their own comments; others cannot', (t) => {
  const { db, repo, advance } = makeRepo();
  t.after(() => db.close());

  const comment = repo.createComment({
    targetType: 'recipe',
    targetId: 'r1',
    userId: 'author',
    body: 'Original text',
  });

  advance(1000);
  const edited = repo.editComment(comment.id, 'author', 'Updated text');
  assert.equal(edited.body, 'Updated text');
  assert.equal(edited.updatedAt, '2026-12-29T10:00:01.000Z');
  assert.equal(edited.createdAt, comment.createdAt);

  // Another ordinary user can neither edit nor delete.
  expectSocialError(() => repo.editComment(comment.id, 'other', 'Hijack'), 'FORBIDDEN');
  expectSocialError(() => repo.deleteComment(comment.id, 'other'), 'FORBIDDEN');

  const deleted = repo.deleteComment(comment.id, 'author');
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.status, 'deleted');
  assert.equal(deleted.body, '');
  assert.equal(deleted.deletedBy, 'author');
  assert.equal(deleted.deletedAt, '2026-12-29T10:00:01.000Z');

  // Deleted comments can no longer be edited, even by the author.
  expectSocialError(
    () => repo.editComment(comment.id, 'author', 'Back from the dead'),
    'COMMENT_DELETED',
  );

  // Empty bodies and over-long bodies are rejected.
  expectSocialError(
    () => repo.createComment({ targetId: 'r1', userId: 'u1', body: '   ' }),
    'INVALID_INPUT',
  );
  expectSocialError(
    () => repo.createComment({ targetId: 'r1', userId: 'u1', body: 'x'.repeat(4001) }),
    'BODY_TOO_LONG',
  );
});

test('moderators can delete any comment but cannot edit someone else’s text', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  const comment = repo.createComment({
    targetType: 'recipe',
    targetId: 'r1',
    userId: 'author',
    body: 'Needs moderation',
  });

  // Moderator cannot silently rewrite the author's comment.
  expectSocialError(
    () => repo.editComment(comment.id, { userId: 'mod-1', role: 'moderator' }, 'Rewritten'),
    'FORBIDDEN',
  );

  // But a moderator can delete it, recording who removed it.
  const removed = repo.deleteComment(comment.id, { userId: 'mod-1', role: 'moderator' });
  assert.equal(removed.deleted, true);
  assert.equal(removed.deletedBy, 'mod-1');
  assert.equal(removed.body, '');

  // Any moderator role (or explicit flag) is accepted.
  const second = repo.createComment({ targetId: 'r1', userId: 'author', body: 'Spam' });
  const flagged = repo.deleteComment(second.id, { userId: 'admin-1', isModerator: true });
  assert.equal(flagged.deleted, true);

  // A non-moderator role is treated as an ordinary user.
  const third = repo.createComment({ targetId: 'r1', userId: 'author', body: 'Fine' });
  expectSocialError(
    () => repo.deleteComment(third.id, { userId: 'editor-1', role: 'editor' }),
    'FORBIDDEN',
  );
});

/* -------------------------------------------------------------------------- */
/* Comments: tombstones                                                       */
/* -------------------------------------------------------------------------- */

test('deleted comments leave a tombstone visible only to moderators', (t) => {
  const { db, repo, advance } = makeRepo();
  t.after(() => db.close());

  const keep = repo.createComment({
    targetType: 'recipe',
    targetId: 'r1',
    userId: 'u1',
    body: 'Still here',
  });
  advance(1000);
  const doomed = repo.createComment({
    targetType: 'recipe',
    targetId: 'r1',
    userId: 'u2',
    body: 'Secret text',
  });
  advance(1000);
  repo.createComment({
    targetType: 'recipe',
    targetId: 'r1',
    userId: 'u3',
    body: 'Reply stays',
    parentId: doomed.id,
  });

  repo.deleteComment(doomed.id, 'u2');

  // Public listing hides the tombstone and its reply branch entirely.
  const publicThreads = repo.listComments('recipe', 'r1');
  assert.equal(publicThreads.length, 1);
  assert.equal(publicThreads[0].id, keep.id);
  assert.equal(repo.countComments('recipe', 'r1'), 1);

  // Moderators see the tombstone, with the original text scrubbed, and can
  // still see the surviving reply underneath it.
  const modThreads = repo.listComments('recipe', 'r1', {
    viewer: { userId: 'mod-1', role: 'moderator' },
  });
  assert.equal(modThreads.length, 2);
  const tombstone = modThreads.find((thread) => thread.id === doomed.id);
  assert.ok(tombstone);
  assert.equal(tombstone.deleted, true);
  assert.equal(tombstone.status, 'deleted');
  assert.equal(tombstone.body, '');
  assert.equal(tombstone.deletedBy, 'u2');
  assert.ok(tombstone.deletedAt);
  assert.equal(tombstone.replies.length, 1);
  assert.equal(tombstone.replies[0].body, 'Reply stays');

  // The stored row never contains the deleted text any more.
  const raw = db
    .prepare(`SELECT body, status FROM ${SOCIAL_COMMENTS_TABLE} WHERE id = ?`)
    .get(doomed.id);
  assert.equal(raw.body, '');
  assert.equal(raw.status, 'deleted');

  // getComment still exposes a tombstone (useful for moderation detail pages).
  const fetched = repo.getComment(doomed.id);
  assert.equal(fetched.deleted, true);
  assert.equal(fetched.body, '');

  // Deleting again is idempotent.
  const again = repo.deleteComment(doomed.id, 'u2');
  assert.equal(again.deleted, true);
  assert.equal(again.deletedAt, tombstone.deletedAt);

  // Replying to a deleted comment is refused.
  expectSocialError(
    () =>
      repo.createComment({
        targetType: 'recipe',
        targetId: 'r1',
        userId: 'u4',
        body: 'Late reply',
        parentId: doomed.id,
      }),
    'PARENT_DELETED',
  );

  // A plain string viewer id never unlocks tombstones.
  const asAuthor = repo.listComments('recipe', 'r1', { viewer: 'u2' });
  assert.equal(asAuthor.length, 1);
});
