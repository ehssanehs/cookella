/**
 * SQLite repository for community engagement: likes and threaded comments
 * (PRD sections 17 and 18).
 *
 * Owns every table and query behind:
 *  - likes on recipes and comments, one per (target, user), with a persisted
 *    per-target like counter that is kept in the same transaction as the like
 *    row and can never drop below zero,
 *  - comments attached to recipes (or collections/submissions) with exactly
 *    one reply level: a reply may point at a top-level comment, never at
 *    another reply,
 *  - soft deletion that leaves a tombstone row (the author's text is cleared)
 *    which is returned only to moderators,
 *  - edit and delete permissions: the author may edit/delete their own
 *    comment, moderators may delete any comment.
 *
 * The repository never opens its own connection: callers pass an open
 * `node:sqlite` `DatabaseSync` handle, and tables are created idempotently so
 * the module works on a fresh database as well as on the project's migrated
 * database. Tables are namespaced (`social_*`) so they cannot collide with
 * the versioned migrations.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const SOCIAL_LIKES_TABLE = 'social_likes';
export const SOCIAL_LIKE_COUNTS_TABLE = 'social_like_counts';
export const SOCIAL_COMMENTS_TABLE = 'social_comments';

/** Idempotent DDL for every table owned by this module and its indexes. */
export const SOCIAL_DDL = `
CREATE TABLE IF NOT EXISTS ${SOCIAL_LIKES_TABLE} (
  target_type TEXT NOT NULL CHECK (target_type IN ('recipe', 'comment')),
  target_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (target_type, target_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_social_likes_target
  ON ${SOCIAL_LIKES_TABLE} (target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_social_likes_user
  ON ${SOCIAL_LIKES_TABLE} (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ${SOCIAL_LIKE_COUNTS_TABLE} (
  target_type TEXT NOT NULL CHECK (target_type IN ('recipe', 'comment')),
  target_id TEXT NOT NULL,
  like_count INTEGER NOT NULL DEFAULT 0 CHECK (like_count >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (target_type, target_id)
);

CREATE TABLE IF NOT EXISTS ${SOCIAL_COMMENTS_TABLE} (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL DEFAULT 'recipe'
    CHECK (target_type IN ('recipe', 'collection', 'submission')),
  target_id TEXT NOT NULL,
  parent_id TEXT REFERENCES ${SOCIAL_COMMENTS_TABLE} (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'visible'
    CHECK (status IN ('visible', 'deleted')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  deleted_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_social_comments_target
  ON ${SOCIAL_COMMENTS_TABLE} (target_type, target_id, status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_social_comments_parent
  ON ${SOCIAL_COMMENTS_TABLE} (parent_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_social_comments_user
  ON ${SOCIAL_COMMENTS_TABLE} (user_id, created_at DESC);
`;

/* -------------------------------------------------------------------------- */
/* Limits, enumerations                                                       */
/* -------------------------------------------------------------------------- */

export const LIKE_TARGET_TYPES = ['recipe', 'comment'] as const;
export type LikeTargetType = (typeof LIKE_TARGET_TYPES)[number];

export const COMMENT_TARGET_TYPES = ['recipe', 'collection', 'submission'] as const;
export type CommentTargetType = (typeof COMMENT_TARGET_TYPES)[number];

export const MAX_COMMENT_LENGTH = 4000;

/** Roles that may delete any comment during moderation. */
export const MODERATOR_ROLES = [
  'super_admin',
  'admin',
  'content_admin',
  'moderator',
] as const;

/** Maximum reply depth: 0 = top-level comment, 1 = reply, 2+ rejected. */
export const MAX_COMMENT_DEPTH = 1;

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type SocialErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_TARGET_TYPE'
  | 'BODY_TOO_LONG'
  | 'FORBIDDEN'
  | 'COMMENT_NOT_FOUND'
  | 'PARENT_NOT_FOUND'
  | 'PARENT_DELETED'
  | 'COMMENT_NESTING_TOO_DEEP'
  | 'COMMENT_DELETED';

/** Typed error raised for invalid social input, permissions or missing rows. */
export class SocialError extends Error {
  readonly code: SocialErrorCode;

  constructor(code: SocialErrorCode, message: string) {
    super(message);
    this.name = 'SocialError';
    this.code = code;
  }
}

/** Type guard for errors raised intentionally by this module. */
export function isSocialError(value: unknown): value is SocialError {
  return value instanceof SocialError;
}

/* -------------------------------------------------------------------------- */
/* Public record types                                                        */
/* -------------------------------------------------------------------------- */

export interface LikeResult {
  readonly targetType: LikeTargetType;
  readonly targetId: string;
  readonly userId: string;
  readonly liked: boolean;
  readonly likeCount: number;
  /** True when this call inserted or removed a like row. */
  readonly changed: boolean;
}

export interface LikeRecord {
  readonly targetType: LikeTargetType;
  readonly targetId: string;
  readonly userId: string;
  readonly createdAt: string;
}

export interface CommentRecord {
  readonly id: string;
  readonly targetType: CommentTargetType;
  readonly targetId: string;
  readonly parentId: string | null;
  readonly userId: string;
  readonly body: string;
  readonly status: 'visible' | 'deleted';
  /** True for a tombstone left behind by a deletion. */
  readonly deleted: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
  readonly deletedBy: string | null;
}

export interface CommentThread extends CommentRecord {
  /** Direct replies. Replies never contain nested replies. */
  readonly replies: readonly CommentRecord[];
}

export interface CreateCommentInput {
  readonly targetType?: CommentTargetType;
  readonly targetId: string;
  readonly userId: string;
  readonly body: string;
  readonly parentId?: string | null;
}

/** A plain user id (author) or an actor object carrying a role. */
export type CommentActor =
  | string
  | {
      readonly userId: string;
      readonly role?: string;
      readonly isModerator?: boolean;
    };

export interface ListCommentsOptions {
  /** Moderator viewers additionally receive tombstoned comments. */
  readonly viewer?: CommentActor;
  readonly limit?: number;
  readonly offset?: number;
}

export interface SocialRepositoryOptions {
  /** Clock used for every timestamp; injectable for deterministic tests. */
  readonly now?: () => Date;
  /** Id generator for comments. */
  readonly idFactory?: () => string;
}

/* -------------------------------------------------------------------------- */
/* Row shapes                                                                 */
/* -------------------------------------------------------------------------- */

interface LikeRow {
  target_type: string;
  target_id: string;
  user_id: string;
  created_at: string;
}

interface CommentRow {
  id: string;
  target_type: string;
  target_id: string;
  parent_id: string | null;
  user_id: string;
  body: string;
  status: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  deleted_by: string | null;
}

function rowToLike(row: LikeRow): LikeRecord {
  return {
    targetType: row.target_type as LikeTargetType,
    targetId: row.target_id,
    userId: row.user_id,
    createdAt: row.created_at,
  };
}

function rowToComment(row: CommentRow): CommentRecord {
  const deleted = row.status === 'deleted';
  return {
    id: row.id,
    targetType: row.target_type as CommentTargetType,
    targetId: row.target_id,
    parentId: row.parent_id,
    userId: row.user_id,
    // A deleted comment's text never leaves the repository.
    body: deleted ? '' : row.body,
    status: deleted ? 'deleted' : 'visible',
    deleted,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    deletedBy: row.deleted_by,
  };
}

/* -------------------------------------------------------------------------- */
/* Input normalisation                                                        */
/* -------------------------------------------------------------------------- */

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SocialError('INVALID_INPUT', `${label} must be a non-empty string.`);
  }
  return value;
}

function normalizeLikeTargetType(value: unknown): LikeTargetType {
  if (value === 'recipe' || value === 'comment') return value;
  throw new SocialError(
    'INVALID_TARGET_TYPE',
    "targetType must be either 'recipe' or 'comment'.",
  );
}

function normalizeCommentTargetType(value: unknown): CommentTargetType {
  if (value === undefined || value === null) return 'recipe';
  if (value === 'recipe' || value === 'collection' || value === 'submission') {
    return value;
  }
  throw new SocialError(
    'INVALID_TARGET_TYPE',
    "targetType must be 'recipe', 'collection' or 'submission'.",
  );
}

function requireBody(value: unknown): string {
  if (typeof value !== 'string') {
    throw new SocialError('INVALID_INPUT', 'body must be a non-empty string.');
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new SocialError('INVALID_INPUT', 'body must be a non-empty string.');
  }
  if (trimmed.length > MAX_COMMENT_LENGTH) {
    throw new SocialError(
      'BODY_TOO_LONG',
      `body must be at most ${MAX_COMMENT_LENGTH} characters.`,
    );
  }
  return trimmed;
}

function normalizeLimit(value: unknown, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > max
  ) {
    throw new SocialError(
      'INVALID_INPUT',
      `limit must be an integer between 0 and ${max}.`,
    );
  }
  return value;
}

function normalizeOffset(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new SocialError('INVALID_INPUT', 'offset must be a non-negative integer.');
  }
  return value;
}

function actorUserId(actor: unknown): string {
  if (typeof actor === 'string') {
    return requireId(actor, 'userId');
  }
  if (actor !== null && typeof actor === 'object') {
    return requireId((actor as { userId?: unknown }).userId, 'userId');
  }
  throw new SocialError('INVALID_INPUT', 'userId must be a non-empty string.');
}

function actorIsModerator(actor: unknown): boolean {
  if (actor === null || typeof actor !== 'object') return false;
  const candidate = actor as { isModerator?: unknown; role?: unknown };
  if (candidate.isModerator === true) return true;
  return (
    typeof candidate.role === 'string' &&
    (MODERATOR_ROLES as readonly string[]).includes(candidate.role)
  );
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Repository over an open `DatabaseSync` handle. Constructing it ensures the
 * social tables exist; it never opens its own connection.
 */
export class SocialRepository {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private readonly idFactory: () => string;

  constructor(db: DatabaseSync, options: SocialRepositoryOptions = {}) {
    this.db = db;
    this.clock = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.db.exec(SOCIAL_DDL);
  }

  private nowIso(): string {
    return this.clock().toISOString();
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Rollback failure must not mask the original error.
      }
      throw error;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Likes                                                                  */
  /* ---------------------------------------------------------------------- */

  private getLikeRow(
    targetType: LikeTargetType,
    targetId: string,
    userId: string,
  ): LikeRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM ${SOCIAL_LIKES_TABLE}
          WHERE target_type = ? AND target_id = ? AND user_id = ?`,
      )
      .get(targetType, targetId, userId) as LikeRow | undefined;
  }

  /**
   * Likes a target. Repeating the like is idempotent: the stored like row
   * and the persisted counter are left untouched and `changed` is false.
   */
  like(
    targetTypeInput: unknown,
    targetIdInput: unknown,
    userIdInput: unknown,
  ): LikeResult {
    const targetType = normalizeLikeTargetType(targetTypeInput);
    const targetId = requireId(targetIdInput, 'targetId');
    const userId = requireId(userIdInput, 'userId');
    return this.transaction(() => {
      const existing = this.getLikeRow(targetType, targetId, userId);
      if (existing !== undefined) {
        return {
          targetType,
          targetId,
          userId,
          liked: true,
          likeCount: this.getLikeCount(targetType, targetId),
          changed: false,
        };
      }
      const ts = this.nowIso();
      this.db
        .prepare(
          `INSERT INTO ${SOCIAL_LIKES_TABLE}
             (target_type, target_id, user_id, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(targetType, targetId, userId, ts);
      this.db
        .prepare(
          `INSERT INTO ${SOCIAL_LIKE_COUNTS_TABLE}
             (target_type, target_id, like_count, updated_at)
           VALUES (?, ?, 1, ?)
           ON CONFLICT (target_type, target_id) DO UPDATE
             SET like_count = like_count + 1, updated_at = excluded.updated_at`,
        )
        .run(targetType, targetId, ts);
      return {
        targetType,
        targetId,
        userId,
        liked: true,
        likeCount: this.getLikeCount(targetType, targetId),
        changed: true,
      };
    });
  }

  /**
   * Removes a like. Unliking a target the user has not liked is idempotent
   * and never decrements the counter; the counter is clamped at zero so it
   * can never go negative.
   */
  unlike(
    targetTypeInput: unknown,
    targetIdInput: unknown,
    userIdInput: unknown,
  ): LikeResult {
    const targetType = normalizeLikeTargetType(targetTypeInput);
    const targetId = requireId(targetIdInput, 'targetId');
    const userId = requireId(userIdInput, 'userId');
    return this.transaction(() => {
      const result = this.db
        .prepare(
          `DELETE FROM ${SOCIAL_LIKES_TABLE}
            WHERE target_type = ? AND target_id = ? AND user_id = ?`,
        )
        .run(targetType, targetId, userId);
      const changed = Number(result.changes) > 0;
      if (changed) {
        this.db
          .prepare(
            `UPDATE ${SOCIAL_LIKE_COUNTS_TABLE}
                SET like_count = MAX(0, like_count - 1), updated_at = ?
              WHERE target_type = ? AND target_id = ?`,
          )
          .run(this.nowIso(), targetType, targetId);
      }
      return {
        targetType,
        targetId,
        userId,
        liked: false,
        likeCount: this.getLikeCount(targetType, targetId),
        changed,
      };
    });
  }

  /** Likes when not liked, unlikes when liked. */
  toggleLike(
    targetTypeInput: unknown,
    targetIdInput: unknown,
    userIdInput: unknown,
  ): LikeResult {
    const targetType = normalizeLikeTargetType(targetTypeInput);
    const targetId = requireId(targetIdInput, 'targetId');
    const userId = requireId(userIdInput, 'userId');
    if (this.isLiked(targetType, targetId, userId)) {
      return this.unlike(targetType, targetId, userId);
    }
    return this.like(targetType, targetId, userId);
  }

  isLiked(targetTypeInput: unknown, targetIdInput: unknown, userIdInput: unknown): boolean {
    const targetType = normalizeLikeTargetType(targetTypeInput);
    const targetId = requireId(targetIdInput, 'targetId');
    const userId = requireId(userIdInput, 'userId');
    return this.getLikeRow(targetType, targetId, userId) !== undefined;
  }

  /** Persisted like count for a target (0 when nobody has liked it). */
  getLikeCount(targetTypeInput: unknown, targetIdInput: unknown): number {
    const targetType = normalizeLikeTargetType(targetTypeInput);
    const targetId = requireId(targetIdInput, 'targetId');
    const row = this.db
      .prepare(
        `SELECT like_count FROM ${SOCIAL_LIKE_COUNTS_TABLE}
          WHERE target_type = ? AND target_id = ?`,
      )
      .get(targetType, targetId) as { like_count: number } | undefined;
    return row === undefined ? 0 : Math.max(0, Number(row.like_count));
  }

  /** Lists every like on a target, newest first. */
  listLikes(targetTypeInput: unknown, targetIdInput: unknown): LikeRecord[] {
    const targetType = normalizeLikeTargetType(targetTypeInput);
    const targetId = requireId(targetIdInput, 'targetId');
    const rows = this.db
      .prepare(
        `SELECT * FROM ${SOCIAL_LIKES_TABLE}
          WHERE target_type = ? AND target_id = ?
          ORDER BY created_at DESC, rowid DESC`,
      )
      .all(targetType, targetId) as unknown as LikeRow[];
    return rows.map(rowToLike);
  }

  /** Lists the likes a user has given, newest first, optionally by type. */
  listUserLikes(userIdInput: unknown, targetTypeInput?: unknown): LikeRecord[] {
    const userId = requireId(userIdInput, 'userId');
    if (targetTypeInput === undefined) {
      const rows = this.db
        .prepare(
          `SELECT * FROM ${SOCIAL_LIKES_TABLE}
            WHERE user_id = ?
            ORDER BY created_at DESC, rowid DESC`,
        )
        .all(userId) as unknown as LikeRow[];
      return rows.map(rowToLike);
    }
    const targetType = normalizeLikeTargetType(targetTypeInput);
    const rows = this.db
      .prepare(
        `SELECT * FROM ${SOCIAL_LIKES_TABLE}
          WHERE user_id = ? AND target_type = ?
          ORDER BY created_at DESC, rowid DESC`,
      )
      .all(userId, targetType) as unknown as LikeRow[];
    return rows.map(rowToLike);
  }

  /**
   * Recomputes the persisted counter from the like rows. Used for repair and
   * verification; returns the reconciled count.
   */
  reconcileLikeCount(targetTypeInput: unknown, targetIdInput: unknown): number {
    const targetType = normalizeLikeTargetType(targetTypeInput);
    const targetId = requireId(targetIdInput, 'targetId');
    return this.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM ${SOCIAL_LIKES_TABLE}
            WHERE target_type = ? AND target_id = ?`,
        )
        .get(targetType, targetId) as { count: number } | undefined;
      const count = Math.max(0, Number(row?.count ?? 0));
      this.db
        .prepare(
          `INSERT INTO ${SOCIAL_LIKE_COUNTS_TABLE}
             (target_type, target_id, like_count, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (target_type, target_id) DO UPDATE
             SET like_count = excluded.like_count, updated_at = excluded.updated_at`,
        )
        .run(targetType, targetId, count, this.nowIso());
      return count;
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Comments                                                               */
  /* ---------------------------------------------------------------------- */

  private getCommentRow(id: string): CommentRow | undefined {
    return this.db
      .prepare(`SELECT * FROM ${SOCIAL_COMMENTS_TABLE} WHERE id = ?`)
      .get(id) as CommentRow | undefined;
  }

  private requireCommentRow(id: unknown): CommentRow {
    const commentId = requireId(id, 'commentId');
    const row = this.getCommentRow(commentId);
    if (row === undefined) {
      throw new SocialError('COMMENT_NOT_FOUND', `Comment ${commentId} does not exist.`);
    }
    return row;
  }

  /** Returns a comment (including a tombstone) or null. */
  getComment(id: unknown): CommentRecord | null {
    const commentId = requireId(id, 'commentId');
    const row = this.getCommentRow(commentId);
    return row === undefined ? null : rowToComment(row);
  }

  /**
   * Creates a top-level comment, or a reply when `parentId` is supplied.
   * Comments are strictly one level deep: replying to a reply is rejected
   * with `COMMENT_NESTING_TOO_DEEP`.
   */
  createComment(input: CreateCommentInput): CommentRecord {
    if (input === null || typeof input !== 'object') {
      throw new SocialError('INVALID_INPUT', 'Comment input must be an object.');
    }
    const targetType = normalizeCommentTargetType(input.targetType);
    const targetId = requireId(input.targetId, 'targetId');
    const userId = requireId(input.userId, 'userId');
    const body = requireBody(input.body);
    let parentId: string | null = null;
    if (input.parentId !== undefined && input.parentId !== null) {
      parentId = requireId(input.parentId, 'parentId');
      const parent = this.getCommentRow(parentId);
      if (parent === undefined) {
        throw new SocialError(
          'PARENT_NOT_FOUND',
          `Parent comment ${parentId} does not exist.`,
        );
      }
      if (parent.parent_id !== null) {
        throw new SocialError(
          'COMMENT_NESTING_TOO_DEEP',
          'Replies to replies are not allowed; comments support one reply level.',
        );
      }
      if (parent.target_type !== targetType || parent.target_id !== targetId) {
        throw new SocialError(
          'INVALID_INPUT',
          'A reply must belong to the same target as its parent comment.',
        );
      }
      if (parent.status === 'deleted') {
        throw new SocialError(
          'PARENT_DELETED',
          'Cannot reply to a deleted comment.',
        );
      }
    }
    const id = this.idFactory();
    const ts = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO ${SOCIAL_COMMENTS_TABLE}
           (id, target_type, target_id, parent_id, user_id, body, status,
            created_at, updated_at, deleted_at, deleted_by)
         VALUES (?, ?, ?, ?, ?, ?, 'visible', ?, ?, NULL, NULL)`,
      )
      .run(id, targetType, targetId, parentId, userId, body, ts, ts);
    return rowToComment(this.requireCommentRow(id));
  }

  /**
   * Edits a comment's body. Only the author may edit, and only while the
   * comment is not deleted.
   */
  editComment(commentIdInput: unknown, actor: CommentActor, bodyInput: unknown): CommentRecord {
    const commentId = requireId(commentIdInput, 'commentId');
    const actorId = actorUserId(actor);
    const body = requireBody(bodyInput);
    const row = this.requireCommentRow(commentId);
    if (row.status === 'deleted') {
      throw new SocialError('COMMENT_DELETED', 'A deleted comment cannot be edited.');
    }
    if (row.user_id !== actorId) {
      throw new SocialError('FORBIDDEN', 'Only the comment author can edit this comment.');
    }
    this.db
      .prepare(
        `UPDATE ${SOCIAL_COMMENTS_TABLE}
            SET body = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(body, this.nowIso(), commentId);
    return rowToComment(this.requireCommentRow(commentId));
  }

  /**
   * Soft-deletes a comment, leaving a tombstone. The author may delete their
   * own comment; a moderator may delete any comment. Deleting twice is
   * idempotent and returns the existing tombstone.
   */
  deleteComment(commentIdInput: unknown, actor: CommentActor): CommentRecord {
    const commentId = requireId(commentIdInput, 'commentId');
    const actorId = actorUserId(actor);
    const moderator = actorIsModerator(actor);
    const row = this.requireCommentRow(commentId);
    if (row.user_id !== actorId && !moderator) {
      throw new SocialError(
        'FORBIDDEN',
        'Only the comment author or a moderator can delete this comment.',
      );
    }
    if (row.status === 'deleted') {
      return rowToComment(row);
    }
    const ts = this.nowIso();
    this.db
      .prepare(
        `UPDATE ${SOCIAL_COMMENTS_TABLE}
            SET status = 'deleted', body = '', deleted_at = ?, deleted_by = ?,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(ts, actorId, ts, commentId);
    return rowToComment(this.requireCommentRow(commentId));
  }

  /**
   * Lists a target's comments as top-level threads with their direct replies.
   * Tombstoned comments are omitted for ordinary viewers and included for
   * moderators (as tombstones whose body is empty).
   */
  listComments(
    targetTypeInput: unknown,
    targetIdInput: unknown,
    options: ListCommentsOptions = {},
  ): CommentThread[] {
    const targetType = normalizeCommentTargetType(targetTypeInput);
    const targetId = requireId(targetIdInput, 'targetId');
    if (options === null || typeof options !== 'object') {
      throw new SocialError('INVALID_INPUT', 'List options must be an object.');
    }
    const viewerModerator = actorIsModerator(options.viewer);
    const limit = normalizeLimit(options.limit, 100, 500);
    const offset = normalizeOffset(options.offset);
    const params: Array<string | number> = [targetType, targetId];
    let statusClause = " AND status = 'visible'";
    if (viewerModerator) statusClause = '';

    const topRows = this.db
      .prepare(
        `SELECT * FROM ${SOCIAL_COMMENTS_TABLE}
          WHERE target_type = ? AND target_id = ? AND parent_id IS NULL${statusClause}
          ORDER BY created_at ASC, rowid ASC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as CommentRow[];

    const topLevel = topRows.map(rowToComment);
    const threadIds = topLevel.map((comment) => comment.id);
    const repliesByParent = new Map<string, CommentRecord[]>();
    if (threadIds.length > 0) {
      const placeholders = threadIds.map(() => '?').join(', ');
      const replyRows = this.db
        .prepare(
          `SELECT * FROM ${SOCIAL_COMMENTS_TABLE}
            WHERE parent_id IN (${placeholders})${statusClause}
            ORDER BY created_at ASC, rowid ASC`,
        )
        .all(...threadIds) as unknown as CommentRow[];
      for (const row of replyRows) {
        const reply = rowToComment(row);
        if (reply.parentId === null) continue;
        const bucket = repliesByParent.get(reply.parentId);
        if (bucket === undefined) repliesByParent.set(reply.parentId, [reply]);
        else bucket.push(reply);
      }
    }

    return topLevel.map((comment) => ({
      ...comment,
      replies: repliesByParent.get(comment.id) ?? [],
    }));
  }

  /**
   * Counts comments a public viewer can see on a target, replies included.
   * Replies hanging under a tombstoned top-level comment are hidden from the
   * public listing and therefore excluded from the count as well.
   */
  countComments(targetTypeInput: unknown, targetIdInput: unknown): number {
    const targetType = normalizeCommentTargetType(targetTypeInput);
    const targetId = requireId(targetIdInput, 'targetId');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
           FROM ${SOCIAL_COMMENTS_TABLE} c
          WHERE c.target_type = ? AND c.target_id = ? AND c.status = 'visible'
            AND (c.parent_id IS NULL OR EXISTS (
              SELECT 1 FROM ${SOCIAL_COMMENTS_TABLE} p
               WHERE p.id = c.parent_id AND p.status = 'visible'
            ))`,
      )
      .get(targetType, targetId) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /** Lists every comment by one user, newest first (tombstones included). */
  listUserComments(userIdInput: unknown): CommentRecord[] {
    const userId = requireId(userIdInput, 'userId');
    const rows = this.db
      .prepare(
        `SELECT * FROM ${SOCIAL_COMMENTS_TABLE}
          WHERE user_id = ?
          ORDER BY created_at DESC, rowid DESC`,
      )
      .all(userId) as unknown as CommentRow[];
    return rows.map(rowToComment);
  }
}
