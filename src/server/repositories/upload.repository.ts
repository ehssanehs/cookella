/**
 * SQLite repository for upload attachment metadata.
 *
 * This is the persistence side of the photo-attachment wiring in
 * `src/server/domain/security/uploads.ts`: `insert` satisfies the domain's
 * `UploadAttachmentIndex`, and `listByTarget` lets a review, cooking-result or
 * AI recognition record look up the photos attached to it.
 *
 * The repository only ever stores metadata returned by the upload domain
 * (validated MIME type, generated storage key, sanitised filename, digest).
 * It is the only module in this feature that issues SQL, matching the project
 * convention that repositories own all database access. The table is created
 * idempotently so the repository can be used with a fresh database or an
 * existing Cookella connection; the same DDL can be folded into the project's
 * migrations later without conflict (`IF NOT EXISTS`).
 */
import type { DatabaseSync } from 'node:sqlite';

import type {
  AttachmentTargetType,
  PhotoAttachmentKind,
  UploadAttachmentRecord,
} from '../domain/security/uploads.ts';
import { isUploadError } from '../domain/security/uploads.ts';

/** Table name used for upload attachment metadata. */
export const UPLOAD_ATTACHMENTS_TABLE = 'upload_attachments';

/** DDL for the attachment table and its target lookup index. */
export const UPLOAD_ATTACHMENTS_DDL = `
CREATE TABLE IF NOT EXISTS ${UPLOAD_ATTACHMENTS_TABLE} (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  owner_id TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  extension TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  caption TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_upload_attachments_target
  ON ${UPLOAD_ATTACHMENTS_TABLE} (target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_upload_attachments_owner
  ON ${UPLOAD_ATTACHMENTS_TABLE} (owner_id);
`;

interface UploadAttachmentRow {
  id: string;
  kind: string;
  target_type: string;
  target_id: string | null;
  owner_id: string;
  storage_key: string;
  url: string;
  original_filename: string;
  mime_type: string;
  extension: string;
  size_bytes: number;
  sha256: string;
  caption: string | null;
  created_at: string;
}

function rowToRecord(row: UploadAttachmentRow): UploadAttachmentRecord {
  return {
    id: row.id,
    kind: row.kind as PhotoAttachmentKind,
    targetType: row.target_type as AttachmentTargetType,
    targetId: row.target_id,
    ownerId: row.owner_id,
    storageKey: row.storage_key,
    url: row.url,
    filename: row.original_filename,
    mimeType: row.mime_type as UploadAttachmentRecord['mimeType'],
    extension: row.extension,
    size: Number(row.size_bytes),
    sha256: row.sha256,
    caption: row.caption,
    createdAt: row.created_at,
  };
}

/**
 * Repository over an open `node:sqlite` `DatabaseSync` handle. Constructing it
 * ensures the attachment table exists; it never opens its own connection, so
 * the caller controls transactions, file location and lifecycle.
 */
export class UploadAttachmentRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(UPLOAD_ATTACHMENTS_DDL);
  }

  /** Inserts a validated attachment record (satisfies `UploadAttachmentIndex`). */
  insert(record: UploadAttachmentRecord): void {
    if (record === null || typeof record !== 'object') {
      throw new TypeError('Attachment record must be an object.');
    }
    this.db
      .prepare(
        `INSERT INTO ${UPLOAD_ATTACHMENTS_TABLE} (
          id, kind, target_type, target_id, owner_id, storage_key, url,
          original_filename, mime_type, extension, size_bytes, sha256, caption, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.kind,
        record.targetType,
        record.targetId,
        record.ownerId,
        record.storageKey,
        record.url,
        record.filename,
        record.mimeType,
        record.extension,
        record.size,
        record.sha256,
        record.caption,
        record.createdAt,
      );
  }

  /** Returns the attachment with the given id, or `null`. */
  findById(id: string): UploadAttachmentRecord | null {
    if (typeof id !== 'string' || id === '') return null;
    const row = this.db
      .prepare(`SELECT * FROM ${UPLOAD_ATTACHMENTS_TABLE} WHERE id = ?`)
      .get(id) as UploadAttachmentRow | undefined;
    return row === undefined ? null : rowToRecord(row);
  }

  /** Returns every attachment attached to a target record, oldest first. */
  listByTarget(
    targetType: AttachmentTargetType,
    targetId: string,
  ): UploadAttachmentRecord[] {
    if (typeof targetType !== 'string' || typeof targetId !== 'string') return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM ${UPLOAD_ATTACHMENTS_TABLE}
         WHERE target_type = ? AND target_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(targetType, targetId) as unknown as UploadAttachmentRow[];
    return rows.map(rowToRecord);
  }

  /** Returns every attachment uploaded by an owner, newest first. */
  listByOwner(ownerId: string): UploadAttachmentRecord[] {
    if (typeof ownerId !== 'string' || ownerId === '') return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM ${UPLOAD_ATTACHMENTS_TABLE}
         WHERE owner_id = ?
         ORDER BY created_at DESC, id DESC`,
      )
      .all(ownerId) as unknown as UploadAttachmentRow[];
    return rows.map(rowToRecord);
  }

  /**
   * Links an existing attachment to a target record (for example, an AI
   * recognition photo stored before its job id existed). Returns `true` when a
   * row was updated.
   */
  attach(
    id: string,
    targetType: AttachmentTargetType,
    targetId: string,
  ): boolean {
    if (typeof id !== 'string' || id === '') return false;
    if (typeof targetType !== 'string' || typeof targetId !== 'string' || targetId === '') {
      return false;
    }
    const result = this.db
      .prepare(
        `UPDATE ${UPLOAD_ATTACHMENTS_TABLE}
         SET target_type = ?, target_id = ?
         WHERE id = ?`,
      )
      .run(targetType, targetId, id);
    return Number(result.changes) > 0;
  }

  /** Deletes the metadata row; returns `true` when a row was removed. */
  delete(id: string): boolean {
    if (typeof id !== 'string' || id === '') return false;
    const result = this.db
      .prepare(`DELETE FROM ${UPLOAD_ATTACHMENTS_TABLE} WHERE id = ?`)
      .run(id);
    return Number(result.changes) > 0;
  }
}

/** Convenience helper: true when `value` is a typed upload-domain error. */
export function isUploadDomainError(value: unknown): boolean {
  return isUploadError(value);
}
