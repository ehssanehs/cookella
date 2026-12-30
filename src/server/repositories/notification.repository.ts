/**
 * In-app notification persistence (PRD section 26).
 *
 * Backs the `notifications` table created by migration 0007 and, for
 * databases created from a bare handle (tests, tools), creates the same table
 * idempotently. Notifications are always written for one owning user, carry a
 * type from the migration's CHECK constraint, localized `title`/`body` text
 * rendered in the recipient's preferred language, and a JSON `data` payload
 * with machine-readable context (submission id, action, state transition).
 *
 * Reads are always scoped by `user_id` so one account can never list or mark
 * read another account's notifications.
 */
import type { DatabaseSync } from 'node:sqlite';

import { isoNow } from './sql-utils.ts';

export const NOTIFICATIONS_TABLE = 'notifications';

/** Idempotent DDL matching migration 0007. */
export const NOTIFICATIONS_DDL = `
CREATE TABLE IF NOT EXISTS ${NOTIFICATIONS_TABLE} (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type TEXT NOT NULL
    CHECK (type IN ('account_verification', 'password_recovery', 'subscription',
                    'submission_status', 'moderation_outcome', 'comment',
                    'follow', 'system', 'digest')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  channel TEXT NOT NULL DEFAULT 'in_app' CHECK (channel IN ('in_app', 'email')),
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON ${NOTIFICATIONS_TABLE} (user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_read_at ON ${NOTIFICATIONS_TABLE} (read_at);
CREATE INDEX IF NOT EXISTS idx_notifications_type ON ${NOTIFICATIONS_TABLE} (type);
`;

export const NOTIFICATION_TYPES = [
  'account_verification',
  'password_recovery',
  'subscription',
  'submission_status',
  'moderation_outcome',
  'comment',
  'follow',
  'system',
  'digest',
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const NOTIFICATION_CHANNELS = ['in_app', 'email'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export interface NotificationRecord {
  readonly id: number;
  readonly userId: number;
  readonly type: NotificationType;
  readonly title: string;
  readonly body: string;
  readonly data: Record<string, unknown>;
  readonly channel: NotificationChannel;
  readonly readAt: string | null;
  readonly createdAt: string;
}

export interface CreateNotificationInput {
  readonly userId: number;
  readonly type: string;
  readonly title: string;
  readonly body: string;
  readonly data?: Record<string, unknown>;
  readonly channel?: string;
  readonly createdAt?: string;
}

export interface ListNotificationsFilter {
  readonly userId: number;
  readonly type?: string;
  readonly unreadOnly?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export class NotificationError extends Error {
  readonly code: 'INVALID_NOTIFICATION';

  constructor(message: string) {
    super(message);
    this.name = 'NotificationError';
    this.code = 'INVALID_NOTIFICATION';
  }
}

interface NotificationRow {
  id: number;
  user_id: number;
  type: string;
  title: string;
  body: string;
  data: string;
  channel: string;
  read_at: string | null;
  created_at: string;
}

function isNotificationType(value: unknown): value is NotificationType {
  return (
    typeof value === 'string' &&
    (NOTIFICATION_TYPES as readonly string[]).includes(value)
  );
}

function isNotificationChannel(value: unknown): value is NotificationChannel {
  return (
    typeof value === 'string' &&
    (NOTIFICATION_CHANNELS as readonly string[]).includes(value)
  );
}

function parseData(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to an empty payload for malformed stored JSON.
  }
  return {};
}

function rowToRecord(row: NotificationRow): NotificationRecord {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    type: row.type as NotificationType,
    title: String(row.title),
    body: String(row.body),
    data: parseData(String(row.data)),
    channel: row.channel as NotificationChannel,
    readAt: row.read_at === null ? null : String(row.read_at),
    createdAt: String(row.created_at),
  };
}

const SELECT_COLUMNS =
  'id, user_id, type, title, body, data, channel, read_at, created_at';

/** Ensures the `notifications` table exists on the supplied connection. */
export function ensureNotificationsTable(db: DatabaseSync): void {
  db.exec(NOTIFICATIONS_DDL);
}

/**
 * Inserts one in-app notification after validating the recipient, type,
 * localized text and optional data payload. Returns the stored record.
 */
export function createNotification(
  db: DatabaseSync,
  input: CreateNotificationInput,
  now: () => Date = () => new Date(),
): NotificationRecord {
  if (
    input === null ||
    typeof input !== 'object' ||
    typeof input.userId !== 'number' ||
    !Number.isInteger(input.userId) ||
    input.userId <= 0
  ) {
    throw new NotificationError('Notification userId must be a positive integer.');
  }
  if (!isNotificationType(input.type)) {
    throw new NotificationError(
      `Unsupported notification type "${String(input.type)}".`,
    );
  }
  if (typeof input.title !== 'string' || input.title.trim() === '') {
    throw new NotificationError('Notification title must be a non-empty string.');
  }
  if (typeof input.body !== 'string' || input.body.trim() === '') {
    throw new NotificationError('Notification body must be a non-empty string.');
  }
  const channel = input.channel === undefined ? 'in_app' : input.channel;
  if (!isNotificationChannel(channel)) {
    throw new NotificationError(
      `Unsupported notification channel "${String(channel)}".`,
    );
  }
  const data = input.data === undefined ? {} : input.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new NotificationError('Notification data must be a plain object.');
  }

  ensureNotificationsTable(db);
  const createdAt = input.createdAt ?? isoNow(now);
  const result = db
    .prepare(
      `INSERT INTO ${NOTIFICATIONS_TABLE}
         (user_id, type, title, body, data, channel, read_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      input.userId,
      input.type,
      input.title.trim(),
      input.body.trim(),
      JSON.stringify(data),
      channel,
      createdAt,
    );

  const stored = getNotificationById(db, Number(result.lastInsertRowid));
  if (stored === null) {
    throw new NotificationError('Notification was not stored.');
  }
  return stored;
}

/** Returns one notification by id, or null when absent. */
export function getNotificationById(
  db: DatabaseSync,
  id: number,
): NotificationRecord | null {
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null;
  ensureNotificationsTable(db);
  const row = db
    .prepare(
      `SELECT ${SELECT_COLUMNS} FROM ${NOTIFICATIONS_TABLE} WHERE id = ?`,
    )
    .get(id) as unknown as NotificationRow | undefined;
  return row === undefined ? null : rowToRecord(row);
}

/** Lists one user's notifications newest first. */
export function listNotifications(
  db: DatabaseSync,
  filter: ListNotificationsFilter,
): NotificationRecord[] {
  if (
    filter === null ||
    typeof filter !== 'object' ||
    typeof filter.userId !== 'number' ||
    !Number.isInteger(filter.userId) ||
    filter.userId <= 0
  ) {
    return [];
  }
  ensureNotificationsTable(db);
  const clauses: string[] = ['user_id = ?'];
  const params: (string | number)[] = [filter.userId];
  if (filter.type !== undefined) {
    clauses.push('type = ?');
    params.push(filter.type);
  }
  if (filter.unreadOnly === true) {
    clauses.push('read_at IS NULL');
  }
  const rawLimit = filter.limit === undefined ? 50 : Math.floor(filter.limit);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(rawLimit, 1), 200)
    : 50;
  const rawOffset = filter.offset === undefined ? 0 : Math.floor(filter.offset);
  const offset = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0;
  const rows = db
    .prepare(
      `SELECT ${SELECT_COLUMNS}
         FROM ${NOTIFICATIONS_TABLE}
        WHERE ${clauses.join(' AND ')}
        ORDER BY id DESC
        LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as unknown as NotificationRow[];
  return rows.map(rowToRecord);
}

/**
 * Marks one notification as read for its owner. Returns the updated record,
 * or null when the notification does not exist or belongs to another user.
 */
export function markNotificationRead(
  db: DatabaseSync,
  userId: number,
  notificationId: number,
  now: () => Date = () => new Date(),
): NotificationRecord | null {
  if (
    typeof userId !== 'number' ||
    !Number.isInteger(userId) ||
    userId <= 0 ||
    typeof notificationId !== 'number' ||
    !Number.isInteger(notificationId) ||
    notificationId <= 0
  ) {
    return null;
  }
  ensureNotificationsTable(db);
  const existing = db
    .prepare(
      `SELECT ${SELECT_COLUMNS} FROM ${NOTIFICATIONS_TABLE}
        WHERE id = ? AND user_id = ?`,
    )
    .get(notificationId, userId) as unknown as NotificationRow | undefined;
  if (existing === undefined) return null;
  if (existing.read_at !== null) return rowToRecord(existing);
  db.prepare(
    `UPDATE ${NOTIFICATIONS_TABLE} SET read_at = ? WHERE id = ? AND user_id = ?`,
  ).run(isoNow(now), notificationId, userId);
  return getNotificationById(db, notificationId);
}
