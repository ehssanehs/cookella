import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  CREATOR_COOKING_RESULTS_TABLE,
  CREATOR_DDL,
  CREATOR_FOLLOWS_TABLE,
  CREATOR_PROFILES_TABLE,
  CREATOR_RECIPE_RATINGS_TABLE,
  CREATOR_RECIPES_TABLE,
  CreatorError,
  CreatorRepository,
  isCreatorError,
} from '../src/server/repositories/creator.repository.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function makeRepo(options = {}) {
  const db = new DatabaseSync(':memory:');
  let current = new Date('2026-12-29T10:00:00.000Z');
  let nextId = 0;
  const repo = new CreatorRepository(db, {
    now: () => new Date(current.getTime()),
    idFactory: () => `result-${++nextId}`,
    ...options,
  });
  return {
    db,
    repo,
    now: () => new Date(current.getTime()),
    setNow(iso) {
      current = new Date(iso);
    },
    advance(ms) {
      current = new Date(current.getTime() + ms);
    },
  };
}

function expectCreatorError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof CreatorError, `expected CreatorError, got ${error}`);
    assert.equal(isCreatorError(error), true);
    assert.equal(error.code, code);
    return true;
  });
}

function seedProfile(repo, userId, displayName = userId) {
  return repo.upsertProfile(userId, { displayName });
}

/* -------------------------------------------------------------------------- */
/* Statistics aggregation                                                     */
/* -------------------------------------------------------------------------- */

test('creator statistics aggregate published recipe count and rating averages exactly for a fixture set', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  seedProfile(repo, 'chef-a', 'Chef A');
  seedProfile(repo, 'chef-b', 'Chef B');
  seedProfile(repo, 'chef-c', 'Chef C');

  // Chef A: two published recipes, one draft, one archived.
  repo.upsertRecipe('chef-a', { recipeId: 'a-1', title: 'Khoresh', status: 'published' });
  repo.upsertRecipe('chef-a', { recipeId: 'a-2', title: 'Tahdig', status: 'published' });
  repo.upsertRecipe('chef-a', { recipeId: 'a-3', title: 'Draft stew', status: 'draft' });
  repo.upsertRecipe('chef-a', { recipeId: 'a-4', title: 'Old soup', status: 'archived' });

  // Chef B: one published recipe.
  repo.upsertRecipe('chef-b', { recipeId: 'b-1', title: 'Fesenjan', status: 'published' });

  // Chef C: only drafts, no ratings.

  // Ratings on A's published recipes, using both independent dimensions.
  repo.rateRecipe('a-1', 'u1', { foodRating: 5, tutorialRating: 4 });
  repo.rateRecipe('a-1', 'u2', { foodRating: 4, tutorialRating: 2 });
  repo.rateRecipe('a-1', 'u3', { foodRating: 4 }); // food only
  repo.rateRecipe('a-2', 'u1', { foodRating: 3, tutorialRating: 5 });
  repo.rateRecipe('a-2', 'u2', { tutorialRating: 4 }); // tutorial only

  // Ratings on draft/archived recipes must not affect any aggregate.
  repo.rateRecipe('a-3', 'u1', { foodRating: 1, tutorialRating: 1 });
  repo.rateRecipe('a-4', 'u1', { foodRating: 1, tutorialRating: 1 });

  // B has its own ratings that must not leak into A.
  repo.rateRecipe('b-1', 'u1', { foodRating: 2, tutorialRating: 2 });
  repo.rateRecipe('b-1', 'u2', { foodRating: 3 });

  const statsA = repo.getStatistics('chef-a');
  assert.deepEqual(statsA, {
    creatorId: 'chef-a',
    publishedRecipeCount: 2,
    ratingCount: 5,
    foodRatingCount: 4,
    // (5 + 4 + 4 + 3) / 4 = 16 / 4 = 4
    foodRatingAverage: 4,
    tutorialRatingCount: 4,
    // (4 + 2 + 5 + 4) / 4 = 15 / 4 = 3.75
    tutorialRatingAverage: 3.75,
    followerCount: 0,
    followingCount: 0,
  });

  const statsB = repo.getStatistics('chef-b');
  assert.equal(statsB.publishedRecipeCount, 1);
  assert.equal(statsB.ratingCount, 2);
  assert.equal(statsB.foodRatingCount, 2);
  // (2 + 3) / 2 = 2.5
  assert.equal(statsB.foodRatingAverage, 2.5);
  assert.equal(statsB.tutorialRatingCount, 1);
  assert.equal(statsB.tutorialRatingAverage, 2);

  // Chef C has no published recipes and no ratings: averages are null.
  const statsC = repo.getStatistics('chef-c');
  assert.equal(statsC.publishedRecipeCount, 0);
  assert.equal(statsC.ratingCount, 0);
  assert.equal(statsC.foodRatingCount, 0);
  assert.equal(statsC.foodRatingAverage, null);
  assert.equal(statsC.tutorialRatingCount, 0);
  assert.equal(statsC.tutorialRatingAverage, null);

  // Publishing the draft moves it and its existing rating into the aggregates.
  repo.setRecipeStatus('chef-a', 'a-3', 'published');
  const afterPublish = repo.getStatistics('chef-a');
  assert.equal(afterPublish.publishedRecipeCount, 3);
  assert.equal(afterPublish.ratingCount, 6);
  assert.equal(afterPublish.foodRatingCount, 5);
  assert.equal(afterPublish.foodRatingAverage, (16 + 1) / 5);
  assert.equal(afterPublish.tutorialRatingCount, 5);
  assert.equal(afterPublish.tutorialRatingAverage, (15 + 1) / 5);

  // Archiving a recipe removes its ratings from the aggregates again.
  repo.setRecipeStatus('chef-a', 'a-1', 'archived');
  const afterArchive = repo.getStatistics('chef-a');
  assert.equal(afterArchive.publishedRecipeCount, 2);
  // a-2 (food 3, tutorial 5/4) + a-3 (food 1, tutorial 1)
  assert.equal(afterArchive.foodRatingCount, 2);
  assert.equal(afterArchive.foodRatingAverage, (3 + 1) / 2);
  assert.equal(afterArchive.tutorialRatingCount, 3);
  assert.equal(afterArchive.tutorialRatingAverage, (5 + 4 + 1) / 3);

  // Updating one rating dimension keeps the other and changes the mean.
  repo.rateRecipe('a-2', 'u1', { foodRating: 4 });
  const updated = repo.getRecipeRating('a-2', 'u1');
  assert.equal(updated.foodRating, 4);
  assert.equal(updated.tutorialRating, 5);
  const afterUpdate = repo.getStatistics('chef-a');
  assert.equal(afterUpdate.foodRatingCount, 2);
  assert.equal(afterUpdate.foodRatingAverage, (4 + 1) / 2);

  // Removing a rating removes it from the aggregate.
  assert.equal(repo.removeRecipeRating('a-2', 'u2'), true);
  assert.equal(repo.removeRecipeRating('a-2', 'u2'), false);
  const afterRemove = repo.getStatistics('chef-a');
  assert.equal(afterRemove.foodRatingCount, 2);
  assert.equal(afterRemove.tutorialRatingCount, 2);
  assert.equal(afterRemove.tutorialRatingAverage, (5 + 1) / 2);

  // Unknown creators have no statistics.
  expectCreatorError(() => repo.getStatistics('nobody'), 'PROFILE_NOT_FOUND');
  expectCreatorError(() => repo.getStatistics(''), 'INVALID_INPUT');
});

/* -------------------------------------------------------------------------- */
/* Follow / unfollow and follower counts                                      */
/* -------------------------------------------------------------------------- */

test('following and unfollowing toggle state and update follower counts', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  seedProfile(repo, 'chef', 'Chef');
  seedProfile(repo, 'fan-1', 'Fan One');
  seedProfile(repo, 'fan-2', 'Fan Two');

  assert.equal(repo.isFollowing('fan-1', 'chef'), false);
  assert.equal(repo.getFollowerCount('chef'), 0);
  assert.equal(repo.getStatistics('chef').followerCount, 0);

  // First follow.
  advance(1_000);
  const first = repo.follow('fan-1', 'chef');
  assert.deepEqual(first, {
    followerId: 'fan-1',
    creatorId: 'chef',
    createdAt: '2026-12-29T10:00:01.000Z',
  });
  assert.equal(repo.isFollowing('fan-1', 'chef'), true);
  assert.equal(repo.getFollowerCount('chef'), 1);
  assert.equal(repo.getStatistics('chef').followerCount, 1);
  assert.equal(repo.getStatistics('fan-1').followingCount, 1);

  // Second follower increments the count.
  setNow('2026-12-29T10:01:00.000Z');
  repo.follow('fan-2', 'chef');
  assert.equal(repo.getFollowerCount('chef'), 2);
  assert.equal(repo.getStatistics('chef').followerCount, 2);
  assert.equal(repo.getStatistics('fan-2').followingCount, 1);

  // Unfollowing toggles state off and decrements the count for that follower.
  assert.equal(repo.unfollow('fan-1', 'chef'), true);
  assert.equal(repo.isFollowing('fan-1', 'chef'), false);
  assert.equal(repo.isFollowing('fan-2', 'chef'), true);
  assert.equal(repo.getFollowerCount('chef'), 1);
  assert.equal(repo.getStatistics('fan-1').followingCount, 0);

  // Unfollowing again is a no-op and does not change the count.
  assert.equal(repo.unfollow('fan-1', 'chef'), false);
  assert.equal(repo.getFollowerCount('chef'), 1);

  // Following again works after unfollow.
  assert.equal(repo.follow('fan-1', 'chef').followerId, 'fan-1');
  assert.equal(repo.isFollowing('fan-1', 'chef'), true);
  assert.equal(repo.getFollowerCount('chef'), 2);

  // Self-follow and unknown creators are refused without changing counts.
  expectCreatorError(() => repo.follow('fan-1', 'fan-1'), 'CANNOT_FOLLOW_SELF');
  expectCreatorError(() => repo.follow('fan-1', 'ghost'), 'CREATOR_NOT_FOUND');
  expectCreatorError(() => repo.follow('', 'chef'), 'INVALID_INPUT');
  expectCreatorError(() => repo.follow('fan-1', ''), 'INVALID_INPUT');
  assert.equal(repo.getFollowerCount('chef'), 2);

  // A user who is not a creator can still follow; a creator can follow another.
  const plainFollower = repo.follow('plain-user', 'chef');
  assert.equal(plainFollower.followerId, 'plain-user');
  assert.equal(repo.getFollowerCount('chef'), 3);
  repo.follow('fan-1', 'fan-2');
  assert.equal(repo.getFollowerCount('fan-2'), 1);
  assert.equal(repo.isFollowing('fan-1', 'fan-2'), true);

  // Follower listings are newest first and empty for hidden creators.
  const followers = repo.listFollowers('chef');
  assert.deepEqual(
    followers.map((entry) => entry.followerId),
    ['plain-user', 'fan-1', 'fan-2'],
  );
});

test('repeated follow attempts are idempotent', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  seedProfile(repo, 'chef', 'Chef');
  seedProfile(repo, 'fan', 'Fan');

  const first = repo.follow('fan', 'chef');
  assert.equal(first.createdAt, '2026-12-29T10:00:00.000Z');

  // Repeating immediately returns the original record and stores one row.
  const again = repo.follow('fan', 'chef');
  assert.deepEqual(again, first);

  // Repeating later still returns the original timestamp and does not bump counts.
  advance(120_000);
  const later = repo.follow('fan', 'chef');
  assert.deepEqual(later, first);
  assert.equal(repo.getFollowerCount('chef'), 1);
  assert.equal(repo.getStatistics('fan').followingCount, 1);

  const rows = db
    .prepare(
      `SELECT COUNT(*) AS count FROM ${CREATOR_FOLLOWS_TABLE}
        WHERE follower_user_id = ? AND creator_user_id = ?`,
    )
    .get('fan', 'chef');
  assert.equal(Number(rows.count), 1);
  assert.equal(
    Number(
      db.prepare(`SELECT COUNT(*) AS count FROM ${CREATOR_FOLLOWS_TABLE}`).get().count,
    ),
    1,
  );

  // Unfollow, then follow again creates a fresh follow with the new timestamp.
  setNow('2026-12-29T11:00:00.000Z');
  assert.equal(repo.unfollow('fan', 'chef'), true);
  assert.equal(repo.getFollowerCount('chef'), 0);
  const refollowed = repo.follow('fan', 'chef');
  assert.equal(refollowed.createdAt, '2026-12-29T11:00:00.000Z');
  assert.equal(repo.getFollowerCount('chef'), 1);
  assert.equal(repo.follow('fan', 'chef').createdAt, '2026-12-29T11:00:00.000Z');
});

/* -------------------------------------------------------------------------- */
/* Following list                                                             */
/* -------------------------------------------------------------------------- */

test('a user following list returns only the creators that user follows', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  seedProfile(repo, 'alice', 'Alice');
  seedProfile(repo, 'chef-b', 'Chef B');
  repo.upsertProfile('chef-b', {
    displayName: 'Chef B',
    bio: 'Bakes bread',
    avatarUrl: 'https://cdn.example.com/b.jpg',
  });
  seedProfile(repo, 'chef-c', 'Chef C');
  seedProfile(repo, 'chef-d', 'Chef D');

  // alice follows chef-b, chef-c and chef-d. chef-d already has another follower.
  repo.follow('bob', 'chef-d');
  advance(1_000);
  repo.follow('alice', 'chef-b');
  advance(1_000);
  repo.follow('alice', 'chef-c');
  advance(1_000);
  repo.follow('alice', 'chef-d');
  // bob follows chef-b too, but only alice's own follows belong in her list.
  repo.follow('bob', 'chef-b');

  const list = repo.listFollowing('alice');
  assert.deepEqual(
    list.map((entry) => entry.creatorId),
    ['chef-d', 'chef-c', 'chef-b'],
  );
  assert.ok(list.every((entry) => ['chef-b', 'chef-c', 'chef-d'].includes(entry.creatorId)));
  assert.ok(!list.some((entry) => entry.creatorId === 'alice' || entry.creatorId === 'bob'));

  const chefB = list.find((entry) => entry.creatorId === 'chef-b');
  assert.deepEqual(chefB, {
    creatorId: 'chef-b',
    displayName: 'Chef B',
    avatarUrl: 'https://cdn.example.com/b.jpg',
    bio: 'Bakes bread',
    followedAt: '2026-12-29T10:00:01.000Z',
    followerCount: 2,
  });

  // Unfollowing removes the entry from the list immediately.
  assert.equal(repo.unfollow('alice', 'chef-c'), true);
  assert.deepEqual(
    repo.listFollowing('alice').map((entry) => entry.creatorId),
    ['chef-d', 'chef-b'],
  );

  // Another user's list is independent.
  assert.deepEqual(
    repo.listFollowing('bob').map((entry) => entry.creatorId),
    ['chef-b', 'chef-d'],
  );
  assert.deepEqual(repo.listFollowing('nobody'), []);

  // Pagination applies after filtering.
  assert.deepEqual(
    repo.listFollowing('alice', { limit: 1, offset: 1 }).map((entry) => entry.creatorId),
    ['chef-b'],
  );
  assert.deepEqual(repo.listFollowing('alice', { limit: 0 }), []);

  // A hidden creator disappears from following lists of every follower.
  repo.hideProfile('chef-d');
  assert.deepEqual(
    repo.listFollowing('alice').map((entry) => entry.creatorId),
    ['chef-b'],
  );
  assert.deepEqual(
    repo.listFollowing('bob').map((entry) => entry.creatorId),
    ['chef-b'],
  );
  // Restoring brings the follow relationship back.
  repo.restoreProfile('chef-d');
  assert.deepEqual(
    repo.listFollowing('alice').map((entry) => entry.creatorId),
    ['chef-d', 'chef-b'],
  );

  // Invalid input is rejected.
  expectCreatorError(() => repo.listFollowing(''), 'INVALID_INPUT');
  expectCreatorError(() => repo.listFollowing('alice', { limit: -1 }), 'INVALID_INPUT');
  expectCreatorError(() => repo.listFollowing('alice', { offset: 1.5 }), 'INVALID_INPUT');
});

/* -------------------------------------------------------------------------- */
/* Hidden / moderated profiles                                                */
/* -------------------------------------------------------------------------- */

test('a hidden (moderated) profile is not returned publicly', (t) => {
  const { db, repo, advance } = makeRepo();
  t.after(() => db.close());

  seedProfile(repo, 'chef', 'Chef');
  repo.upsertProfile('chef', {
    displayName: 'Chef',
    bio: 'Public bio',
    links: [{ label: 'Site', url: 'https://chef.example.com' }],
  });
  seedProfile(repo, 'other', 'Other Chef');
  repo.upsertRecipe('chef', { recipeId: 'r-1', title: 'Rice', status: 'published' });
  repo.rateRecipe('r-1', 'u1', { foodRating: 5, tutorialRating: 4 });
  repo.follow('fan-1', 'chef');
  repo.follow('fan-2', 'chef');
  repo.addCookingResult('chef', { recipeId: 'r-1', cookUserId: 'fan-1', rating: 5 });

  // Before moderation the profile is public with full detail.
  const before = repo.getPublicProfile('chef');
  assert.equal(before.userId, 'chef');
  assert.equal(before.displayName, 'Chef');
  assert.equal(before.bio, 'Public bio');
  assert.deepEqual(before.links, [{ label: 'Site', url: 'https://chef.example.com' }]);
  assert.equal(before.statistics.publishedRecipeCount, 1);
  assert.equal(before.statistics.foodRatingAverage, 5);
  assert.equal(before.statistics.tutorialRatingAverage, 4);
  assert.equal(before.statistics.followerCount, 2);
  assert.equal(before.recentCookingResults.length, 1);
  assert.deepEqual(
    repo.listPublicCreators().map((entry) => entry.userId).sort(),
    ['chef', 'other'],
  );

  // Moderator hides the profile.
  advance(5_000);
  const hidden = repo.hideProfile('chef');
  assert.equal(hidden.status, 'hidden');
  assert.equal(hidden.updatedAt, '2026-12-29T10:00:05.000Z');
  // Hiding again is idempotent and does not touch updatedAt.
  advance(5_000);
  assert.equal(repo.hideProfile('chef').updatedAt, '2026-12-29T10:00:05.000Z');

  // Public reads no longer expose the profile in any form.
  assert.equal(repo.getPublicProfile('chef'), null);
  assert.deepEqual(
    repo.listPublicCreators().map((entry) => entry.userId),
    ['other'],
  );
  assert.deepEqual(repo.listFollowing('fan-1'), []);
  assert.deepEqual(repo.listFollowers('chef'), []);
  assert.deepEqual(repo.listRecentCookingResults('chef'), []);
  expectCreatorError(() => repo.follow('fan-3', 'chef'), 'CREATOR_NOT_FOUND');
  assert.equal(repo.isFollowing('fan-3', 'chef'), false);

  // Moderator-facing reads still work, and the stored follower count is intact.
  const moderated = repo.getProfile('chef');
  assert.equal(moderated.status, 'hidden');
  assert.equal(repo.getStatistics('chef').followerCount, 2);
  assert.equal(repo.getFollowerCount('chef'), 2);
  assert.equal(repo.getProfile('ghost'), null);
  assert.equal(repo.getPublicProfile('ghost'), null);

  // Editing the profile does not silently restore it.
  repo.upsertProfile('chef', { displayName: 'Chef Renamed', bio: 'Edited' });
  assert.equal(repo.getProfile('chef').status, 'hidden');
  assert.equal(repo.getPublicProfile('chef'), null);

  // Restoring makes the profile public again with its relationships intact.
  const restored = repo.restoreProfile('chef');
  assert.equal(restored.status, 'active');
  assert.equal(repo.getPublicProfile('chef').displayName, 'Chef Renamed');
  assert.equal(repo.getPublicProfile('chef').statistics.followerCount, 2);
  assert.deepEqual(
    repo.listFollowing('fan-1').map((entry) => entry.creatorId),
    ['chef'],
  );
  assert.deepEqual(
    repo.listPublicCreators().map((entry) => entry.userId).sort(),
    ['chef', 'other'],
  );

  // Unknown profile status changes fail with a typed error.
  expectCreatorError(() => repo.setProfileStatus('ghost', 'hidden'), 'PROFILE_NOT_FOUND');
  expectCreatorError(() => repo.setProfileStatus('chef', 'deleted'), 'INVALID_INPUT');
  expectCreatorError(() => repo.hideProfile(''), 'INVALID_INPUT');
});

/* -------------------------------------------------------------------------- */
/* Profiles, links and public listing                                         */
/* -------------------------------------------------------------------------- */

test('profiles store bio, avatar and permitted links and are validated', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  const created = repo.upsertProfile('chef', {
    displayName: '  Chef Sara  ',
    bio: '  Persian home cooking  ',
    avatarUrl: 'https://cdn.example.com/sara.png',
    links: [
      { label: ' Website ', url: 'https://sara.example.com' },
      { label: 'YouTube', url: 'http://video.example.com/sara' },
    ],
  });
  assert.deepEqual(created, {
    userId: 'chef',
    displayName: 'Chef Sara',
    bio: 'Persian home cooking',
    avatarUrl: 'https://cdn.example.com/sara.png',
    links: [
      { label: 'Website', url: 'https://sara.example.com' },
      { label: 'YouTube', url: 'http://video.example.com/sara' },
    ],
    status: 'active',
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-29T10:00:00.000Z',
  });

  // Updating preserves createdAt and replaces editable fields.
  advance(10_000);
  const updated = repo.upsertProfile('chef', { displayName: 'Chef Sara K' });
  assert.equal(updated.displayName, 'Chef Sara K');
  assert.equal(updated.bio, null);
  assert.equal(updated.avatarUrl, null);
  assert.deepEqual(updated.links, []);
  assert.equal(updated.createdAt, '2026-12-29T10:00:00.000Z');
  assert.equal(updated.updatedAt, '2026-12-29T10:00:10.000Z');
  assert.deepEqual(repo.getProfile('chef'), updated);

  // Rejections leave the stored profile untouched.
  expectCreatorError(() => repo.upsertProfile('chef', { displayName: '   ' }), 'INVALID_INPUT');
  expectCreatorError(() => repo.upsertProfile('chef', null), 'INVALID_INPUT');
  expectCreatorError(() => repo.upsertProfile('chef', { displayName: 42 }), 'INVALID_INPUT');
  expectCreatorError(
    () => repo.upsertProfile('chef', { displayName: 'x'.repeat(121) }),
    'INVALID_INPUT',
  );
  expectCreatorError(
    () => repo.upsertProfile('chef', { displayName: 'x', bio: 'b'.repeat(2001) }),
    'INVALID_INPUT',
  );
  for (const badUrl of ['javascript:alert(1)', 'ftp://example.com', 'not a url']) {
    expectCreatorError(
      () => repo.upsertProfile('chef', { displayName: 'x', avatarUrl: badUrl }),
      'INVALID_INPUT',
    );
  }
  // An empty avatar string clears the image.
  repo.upsertProfile('chef', { displayName: 'Chef Sara K', avatarUrl: 'https://cdn.example.com/a.png' });
  assert.equal(
    repo.upsertProfile('chef', { displayName: 'Chef Sara K', avatarUrl: '  ' }).avatarUrl,
    null,
  );
  expectCreatorError(
    () => repo.upsertProfile('chef', { displayName: 'x', links: 'nope' }),
    'INVALID_INPUT',
  );
  expectCreatorError(
    () =>
      repo.upsertProfile('chef', {
        displayName: 'x',
        links: [{ label: 'Bad', url: 'javascript:alert(1)' }],
      }),
    'INVALID_INPUT',
  );
  expectCreatorError(
    () =>
      repo.upsertProfile('chef', {
        displayName: 'x',
        links: Array.from({ length: 6 }, (_, i) => ({
          label: `L${i}`,
          url: `https://example.com/${i}`,
        })),
      }),
    'INVALID_INPUT',
  );
  expectCreatorError(() => repo.upsertProfile('', { displayName: 'x' }), 'INVALID_INPUT');
  assert.equal(repo.getProfile('chef').displayName, 'Chef Sara K');

  // Public listing orders active creators by follower count, then name.
  repo.upsertProfile('ana', { displayName: 'Ana' });
  repo.upsertProfile('zoe', { displayName: 'Zoe' });
  setNow('2026-12-29T11:00:00.000Z');
  repo.follow('u1', 'zoe');
  repo.follow('u2', 'zoe');
  repo.follow('u1', 'ana');
  const listed = repo.listPublicCreators();
  assert.deepEqual(
    listed.map((entry) => entry.userId),
    ['zoe', 'ana', 'chef'],
  );
  assert.equal(listed[0].statistics.followerCount, 2);
  assert.equal(listed[1].statistics.followerCount, 1);
  assert.deepEqual(
    repo.listPublicCreators({ limit: 2, offset: 1 }).map((entry) => entry.userId),
    ['ana', 'chef'],
  );

  // Deleting a profile removes it and every dependent row.
  repo.upsertRecipe('zoe', { recipeId: 'z-1', title: 'Zucchini', status: 'published' });
  repo.rateRecipe('z-1', 'u1', { foodRating: 4 });
  repo.addCookingResult('zoe', { recipeId: 'z-1', cookUserId: 'u1', rating: 4 });
  assert.equal(repo.deleteProfile('zoe'), true);
  assert.equal(repo.deleteProfile('zoe'), false);
  assert.equal(repo.getProfile('zoe'), null);
  assert.equal(repo.getRecipe('z-1'), null);
  assert.equal(repo.getRecipeRating('z-1', 'u1'), null);
  assert.deepEqual(repo.listFollowers('zoe'), []);
  assert.deepEqual(
    repo.listFollowing('u1').map((entry) => entry.creatorId),
    ['ana'],
  );
  const leftovers = db
    .prepare(
      `SELECT COUNT(*) AS count FROM ${CREATOR_COOKING_RESULTS_TABLE}
        WHERE creator_user_id = 'zoe'`,
    )
    .get();
  assert.equal(Number(leftovers.count), 0);
  expectCreatorError(() => repo.deleteProfile(''), 'INVALID_INPUT');
});

/* -------------------------------------------------------------------------- */
/* Recipes, ratings and cooking results                                       */
/* -------------------------------------------------------------------------- */

test('recipe publication records are creator-owned and validate status transitions', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  seedProfile(repo, 'chef', 'Chef');
  seedProfile(repo, 'rival', 'Rival');

  advance(1_000);
  const draft = repo.upsertRecipe('chef', {
    recipeId: 'r-1',
    title: '  Ghormeh sabzi  ',
    status: 'draft',
  });
  assert.deepEqual(draft, {
    recipeId: 'r-1',
    creatorId: 'chef',
    title: 'Ghormeh sabzi',
    status: 'draft',
    publishedAt: null,
    createdAt: '2026-12-29T10:00:01.000Z',
    updatedAt: '2026-12-29T10:00:01.000Z',
  });
  assert.equal(repo.getStatistics('chef').publishedRecipeCount, 0);

  // Publishing assigns publishedAt from the clock when absent.
  setNow('2026-12-29T10:05:00.000Z');
  const published = repo.setRecipeStatus('chef', 'r-1', 'published');
  assert.equal(published.status, 'published');
  assert.equal(published.publishedAt, '2026-12-29T10:05:00.000Z');
  assert.equal(published.updatedAt, '2026-12-29T10:05:00.000Z');
  assert.equal(published.createdAt, '2026-12-29T10:00:01.000Z');
  assert.equal(repo.getStatistics('chef').publishedRecipeCount, 1);

  // Another creator can neither claim nor change the recipe.
  expectCreatorError(
    () => repo.upsertRecipe('rival', { recipeId: 'r-1', title: 'Stolen' }),
    'RECIPE_NOT_FOUND',
  );
  expectCreatorError(
    () => repo.setRecipeStatus('rival', 'r-1', 'archived'),
    'RECIPE_NOT_FOUND',
  );
  assert.equal(repo.removeRecipe('rival', 'r-1'), false);
  assert.equal(repo.getRecipe('r-1').creatorId, 'chef');

  // Upsert by the owner updates title/status and keeps the original publication time.
  setNow('2026-12-29T11:00:00.000Z');
  const updated = repo.upsertRecipe('chef', {
    recipeId: 'r-1',
    title: 'Ghormeh sabzi (family recipe)',
    status: 'published',
  });
  assert.equal(updated.title, 'Ghormeh sabzi (family recipe)');
  assert.equal(updated.publishedAt, '2026-12-29T10:05:00.000Z');
  assert.equal(updated.updatedAt, '2026-12-29T11:00:00.000Z');

  // Explicit publication date and unpublishing are supported.
  const backdated = repo.upsertRecipe('chef', {
    recipeId: 'r-2',
    title: 'Ash reshteh',
    status: 'published',
    publishedAt: '2026-12-01T08:00:00.000Z',
  });
  assert.equal(backdated.publishedAt, '2026-12-01T08:00:00.000Z');
  const unpublished = repo.setRecipeStatus('chef', 'r-2', 'draft');
  assert.equal(unpublished.status, 'draft');
  assert.equal(repo.getStatistics('chef').publishedRecipeCount, 1);

  // Listings can be filtered by status and are newest publication first.
  setNow('2026-12-29T12:00:00.000Z');
  repo.upsertRecipe('chef', { recipeId: 'r-3', title: 'Tahchin', status: 'published' });
  assert.deepEqual(
    repo.listCreatorRecipes('chef').map((recipe) => recipe.recipeId),
    ['r-3', 'r-1', 'r-2'],
  );
  assert.deepEqual(
    repo.listCreatorRecipes('chef', { status: 'published' }).map((recipe) => recipe.recipeId),
    ['r-3', 'r-1'],
  );
  assert.deepEqual(repo.listCreatorRecipes('rival'), []);

  // Removing a recipe also removes its ratings and cooking results list entry.
  repo.rateRecipe('r-3', 'u1', { foodRating: 5 });
  repo.addCookingResult('chef', { recipeId: 'r-3', cookUserId: 'u1' });
  assert.equal(repo.removeRecipe('chef', 'r-3'), true);
  assert.equal(repo.removeRecipe('chef', 'r-3'), false);
  assert.equal(repo.getRecipe('r-3'), null);
  assert.equal(repo.getRecipeRating('r-3', 'u1'), null);
  assert.equal(repo.getStatistics('chef').publishedRecipeCount, 1);
  assert.deepEqual(repo.listRecentCookingResults('chef'), []);

  // Validation.
  expectCreatorError(
    () => repo.upsertRecipe('chef', { recipeId: '', title: 'x' }),
    'INVALID_INPUT',
  );
  expectCreatorError(
    () => repo.upsertRecipe('chef', { recipeId: 'r-9', title: '  ' }),
    'INVALID_INPUT',
  );
  expectCreatorError(
    () => repo.upsertRecipe('chef', { recipeId: 'r-9', title: 'x', status: 'gone' }),
    'INVALID_INPUT',
  );
  expectCreatorError(
    () => repo.upsertRecipe('chef', { recipeId: 'r-9', title: 'x', status: 'draft', publishedAt: 'nope' }),
    'INVALID_INPUT',
  );
  expectCreatorError(
    () => repo.upsertRecipe('ghost', { recipeId: 'r-9', title: 'x' }),
    'PROFILE_NOT_FOUND',
  );
  expectCreatorError(() => repo.setRecipeStatus('chef', 'missing', 'published'), 'RECIPE_NOT_FOUND');
  expectCreatorError(() => repo.getRecipe(''), 'INVALID_INPUT');
});

test('ratings track food and tutorial dimensions independently', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  seedProfile(repo, 'chef', 'Chef');
  repo.upsertRecipe('chef', { recipeId: 'r-1', title: 'Kebab', status: 'published' });

  advance(1_000);
  const foodOnly = repo.rateRecipe('r-1', 'u1', { foodRating: 5 });
  assert.deepEqual(foodOnly, {
    recipeId: 'r-1',
    userId: 'u1',
    foodRating: 5,
    tutorialRating: null,
    createdAt: '2026-12-29T10:00:01.000Z',
    updatedAt: '2026-12-29T10:00:01.000Z',
  });
  assert.deepEqual(repo.getRecipeRating('r-1', 'u1'), foodOnly);

  // Adding the tutorial dimension later keeps createdAt and the food rating.
  setNow('2026-12-29T10:10:00.000Z');
  const both = repo.rateRecipe('r-1', 'u1', { tutorialRating: 3 });
  assert.equal(both.foodRating, 5);
  assert.equal(both.tutorialRating, 3);
  assert.equal(both.createdAt, '2026-12-29T10:00:01.000Z');
  assert.equal(both.updatedAt, '2026-12-29T10:10:00.000Z');

  // Explicit null clears exactly one dimension.
  const clearedFood = repo.rateRecipe('r-1', 'u1', { foodRating: null });
  assert.equal(clearedFood.foodRating, null);
  assert.equal(clearedFood.tutorialRating, 3);

  // A second user's rating is stored separately and listed newest first.
  setNow('2026-12-29T10:20:00.000Z');
  repo.rateRecipe('r-1', 'u2', { tutorialRating: 4 });
  assert.deepEqual(
    repo.listRecipeRatings('r-1').map((rating) => rating.userId),
    ['u2', 'u1'],
  );
  assert.equal(repo.getRecipeRating('r-1', 'u3'), null);

  // Both dimensions omitted/null on create is refused.
  expectCreatorError(() => repo.rateRecipe('r-1', 'u3', {}), 'INVALID_INPUT');
  expectCreatorError(
    () => repo.rateRecipe('r-1', 'u3', { foodRating: null, tutorialRating: null }),
    'INVALID_INPUT',
  );
  // Invalid values are refused with INVALID_RATING and nothing is stored.
  for (const bad of [0, 6, 2.5, '5', Number.NaN]) {
    expectCreatorError(
      () => repo.rateRecipe('r-1', 'u3', { foodRating: bad }),
      'INVALID_RATING',
    );
    expectCreatorError(
      () => repo.rateRecipe('r-1', 'u3', { tutorialRating: bad }),
      'INVALID_RATING',
    );
  }
  assert.equal(repo.getRecipeRating('r-1', 'u3'), null);
  assert.equal(repo.listRecipeRatings('r-1').length, 2);

  // Unknown recipes and invalid ids are rejected.
  expectCreatorError(
    () => repo.rateRecipe('missing', 'u1', { foodRating: 5 }),
    'RECIPE_NOT_FOUND',
  );
  expectCreatorError(() => repo.rateRecipe('r-1', '', { foodRating: 5 }), 'INVALID_INPUT');
  expectCreatorError(() => repo.getRecipeRating('', 'u1'), 'INVALID_INPUT');
});

test('public profile includes recent cooking results while respecting hiding and moderation', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  seedProfile(repo, 'chef', 'Chef');
  repo.upsertRecipe('chef', { recipeId: 'r-1', title: 'Soup', status: 'published' });
  repo.upsertRecipe('chef', { recipeId: 'r-2', title: 'Draft', status: 'draft' });

  advance(1_000);
  const first = repo.addCookingResult('chef', {
    recipeId: 'r-1',
    cookUserId: 'fan-1',
    rating: 5,
    note: '  Turned out great  ',
    photoUrl: '/uploads/results/one.jpg',
  });
  assert.deepEqual(first, {
    id: 'result-1',
    creatorId: 'chef',
    recipeId: 'r-1',
    recipeTitle: 'Soup',
    cookUserId: 'fan-1',
    rating: 5,
    note: 'Turned out great',
    photoUrl: '/uploads/results/one.jpg',
    visibility: 'visible',
    cookedAt: '2026-12-29T10:00:01.000Z',
    createdAt: '2026-12-29T10:00:01.000Z',
  });

  // Explicit cookedAt backdates and determines ordering.
  const second = repo.addCookingResult('chef', {
    recipeId: 'r-1',
    cookUserId: 'fan-2',
    rating: 4,
    photoUrl: 'https://cdn.example.com/result-2.jpg',
    cookedAt: '2026-12-28T18:00:00.000Z',
  });
  assert.equal(second.cookedAt, '2026-12-28T18:00:00.000Z');
  assert.equal(second.createdAt, '2026-12-29T10:00:01.000Z');

  setNow('2026-12-29T12:00:00.000Z');
  const third = repo.addCookingResult('chef', {
    recipeId: 'r-1',
    cookUserId: 'fan-3',
    note: 'Needed more salt',
  });
  assert.equal(third.note, 'Needed more salt');
  assert.equal(third.rating, null);
  assert.equal(third.photoUrl, null);

  // Newest cooked result first; limit applies.
  assert.deepEqual(
    repo.listRecentCookingResults('chef').map((entry) => entry.id),
    ['result-3', 'result-1', 'result-2'],
  );
  assert.deepEqual(
    repo.listRecentCookingResults('chef', { limit: 2 }).map((entry) => entry.id),
    ['result-3', 'result-1'],
  );
  assert.deepEqual(
    repo.listRecentCookingResults('chef', { limit: 1, offset: 1 }).map((entry) => entry.id),
    ['result-1'],
  );

  // The public profile embeds the most recent results (default 5).
  const profile = repo.getPublicProfile('chef');
  assert.deepEqual(
    profile.recentCookingResults.map((entry) => entry.id),
    ['result-3', 'result-1', 'result-2'],
  );
  assert.equal(repo.getPublicProfile('chef', { recentResultsLimit: 1 }).recentCookingResults.length, 1);

  // Hiding one result removes it from public listings but keeps it addressable.
  advance(5_000);
  const hidden = repo.setCookingResultVisibility('result-3', 'hidden');
  assert.equal(hidden.visibility, 'hidden');
  assert.deepEqual(
    repo.listRecentCookingResults('chef').map((entry) => entry.id),
    ['result-1', 'result-2'],
  );
  assert.equal(repo.getCookingResult('result-3').visibility, 'hidden');
  assert.equal(
    repo.setCookingResultVisibility('result-3', 'visible').visibility,
    'visible',
  );

  // Draft recipes do not accept results and never appear in listings.
  expectCreatorError(
    () => repo.addCookingResult('chef', { recipeId: 'r-2', cookUserId: 'fan-1' }),
    'RECIPE_NOT_FOUND',
  );
  expectCreatorError(
    () => repo.addCookingResult('chef', { recipeId: 'missing', cookUserId: 'fan-1' }),
    'RECIPE_NOT_FOUND',
  );
  expectCreatorError(
    () => repo.addCookingResult('other', { recipeId: 'r-1', cookUserId: 'fan-1' }),
    'RECIPE_NOT_FOUND',
  );

  // Validation of rating, note, photo and ids.
  expectCreatorError(
    () => repo.addCookingResult('chef', { recipeId: 'r-1', cookUserId: 'fan-1', rating: 9 }),
    'INVALID_RATING',
  );
  expectCreatorError(
    () => repo.addCookingResult('chef', { recipeId: 'r-1', cookUserId: 'fan-1', rating: 1.5 }),
    'INVALID_RATING',
  );
  expectCreatorError(
    () =>
      repo.addCookingResult('chef', {
        recipeId: 'r-1',
        cookUserId: 'fan-1',
        photoUrl: 'javascript:alert(1)',
      }),
    'INVALID_INPUT',
  );
  expectCreatorError(
    () =>
      repo.addCookingResult('chef', {
        recipeId: 'r-1',
        cookUserId: 'fan-1',
        photoUrl: '//evil.example.com/x.jpg',
      }),
    'INVALID_INPUT',
  );
  expectCreatorError(
    () => repo.addCookingResult('chef', { recipeId: 'r-1', cookUserId: 'fan-1', cookedAt: 'nope' }),
    'INVALID_INPUT',
  );
  expectCreatorError(
    () => repo.addCookingResult('chef', { recipeId: 'r-1', cookUserId: '' }),
    'INVALID_INPUT',
  );
  expectCreatorError(() => repo.setCookingResultVisibility('result-1', 'gone'), 'INVALID_INPUT');
  expectCreatorError(() => repo.setCookingResultVisibility('missing', 'hidden'), 'RESULT_NOT_FOUND');

  // Deletion removes the result permanently.
  assert.equal(repo.deleteCookingResult('result-2'), true);
  assert.equal(repo.deleteCookingResult('result-2'), false);
  assert.deepEqual(
    repo.listRecentCookingResults('chef').map((entry) => entry.id),
    ['result-3', 'result-1'],
  );

  // Archiving the only recipe clears the recent results listing on profile.
  repo.setRecipeStatus('chef', 'r-1', 'archived');
  assert.deepEqual(repo.listRecentCookingResults('chef'), []);
  assert.deepEqual(repo.getPublicProfile('chef').recentCookingResults, []);
});

/* -------------------------------------------------------------------------- */
/* Schema / persistence                                                       */
/* -------------------------------------------------------------------------- */

test('constructor creates all creator tables idempotently and preserves existing data', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());

  const first = new CreatorRepository(db, {
    now: () => new Date('2026-12-29T10:00:00.000Z'),
    idFactory: () => 'result-1',
  });
  first.upsertProfile('chef', { displayName: 'Kept Chef', bio: 'Kept bio' });
  first.upsertRecipe('chef', { recipeId: 'r-1', title: 'Kept recipe' });
  first.rateRecipe('r-1', 'u1', { foodRating: 5, tutorialRating: 4 });
  first.follow('u1', 'chef');
  first.addCookingResult('chef', { recipeId: 'r-1', cookUserId: 'u1', rating: 5 });

  // Constructing again on the same handle is a no-op for schema and data.
  const second = new CreatorRepository(db, {
    now: () => new Date('2026-12-29T11:00:00.000Z'),
    idFactory: () => 'result-2',
  });
  assert.equal(second.getProfile('chef').displayName, 'Kept Chef');
  assert.equal(second.getRecipe('r-1').title, 'Kept recipe');
  assert.equal(second.getRecipeRating('r-1', 'u1').foodRating, 5);
  assert.equal(second.isFollowing('u1', 'chef'), true);
  assert.equal(second.listRecentCookingResults('chef').length, 1);
  assert.equal(second.getStatistics('chef').followerCount, 1);

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  for (const expected of [
    CREATOR_COOKING_RESULTS_TABLE,
    CREATOR_FOLLOWS_TABLE,
    CREATOR_PROFILES_TABLE,
    CREATOR_RECIPES_TABLE,
    CREATOR_RECIPE_RATINGS_TABLE,
  ]) {
    assert.ok(tables.includes(expected), `missing table ${expected}`);
  }

  // The exported DDL can be executed directly without error.
  assert.doesNotThrow(() => db.exec(CREATOR_DDL));
});
