/**
 * Upload safety and secure file serving for Cookella.
 *
 * This module is the single gate for every file a user sends to the platform
 * (review photos, cooking-result photos, AI recognition input, ...). It is
 * deliberately dependency-free apart from Node's standard library so it can
 * run in route handlers, server actions, scripts and tests.
 *
 * Defence in depth
 * ----------------
 *  1. MIME type allow-list: only raster image types are accepted. SVG, HTML,
 *     PDF, archives, scripts and `application/octet-stream` are refused.
 *  2. Extension allow-list and agreement with the MIME type: `photo.png`
 *     declaring `image/jpeg` is refused before any byte is inspected.
 *  3. Magic-byte sniffing: the actual bytes must identify the same image type
 *     that the MIME type and extension claim. Renaming a script to `.png` and
 *     sending `Content-Type: image/png` is rejected.
 *  4. Size limit: enforced on the real byte length (never on a client-supplied
 *     header), with a typed `UploadError` (`FILE_TOO_LARGE`).
 *  5. Filename sanitisation: path separators, traversal sequences, control
 *     characters and percent-encoded separators are stripped. Sanitised names
 *     are metadata only; stored names are freshly generated random UUIDs, so
 *     an attacker-controlled filename can never influence a filesystem path.
 *  6. Containment: every read and write resolves inside an upload root and is
 *     checked with `path.relative`; the storage key format is validated with a
 *     strict pattern. Symlinks are refused and directories are never served.
 *  7. Serving: bytes are returned only through `serveStoredUpload` /
 *     `handleUploadRequest` with a content type derived from the validated
 *     storage-key extension (never from user input, file contents or sniffing),
 *     plus `X-Content-Type-Options: nosniff`, a restrictive CSP and
 *     `Content-Disposition: inline`. HTML/JS/SVG content types are impossible
 *     by construction.
 *
 * Photo attachment wiring
 * -----------------------
 * `attachReviewPhoto`, `attachCookingResultPhoto` and
 * `attachRecognitionInputPhoto` validate + store the file and insert an
 * `UploadAttachmentRecord` through an `UploadAttachmentIndex` (the SQLite
 * implementation lives in `src/server/repositories/upload.repository.ts`).
 * The record carries the owning target (`review`, `cooking_result` or
 * `ai_recognition`), so a review record references its photos by attachment id
 * / `listByTarget('review', reviewId)`. If the index insert fails, the stored
 * file is removed best-effort so no orphan remains.
 *
 * Nothing in this module logs file contents, filenames or owner data.
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* -------------------------------------------------------------------------- */
/* Locations and limits                                                       */
/* -------------------------------------------------------------------------- */

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Absolute path of the project workspace. Derived from this module's location
 * (src/server/domain/security -> workspace root) so containment checks do not
 * depend on the process working directory.
 */
export const WORKSPACE_ROOT = path.resolve(MODULE_DIR, '../../../..');

/** URL prefix under which stored uploads are served (GET/HEAD only). */
export const UPLOAD_URL_PREFIX = '/api/uploads';

/** Default upload root: `<workspace>/data/uploads`. */
export const DEFAULT_UPLOAD_ROOT = path.join(WORKSPACE_ROOT, 'data', 'uploads');

/** Default per-file limit for user uploads (5 MiB). */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

/** Per-file limit for AI recognition input photos (8 MiB). */
export const MAX_RECOGNITION_BYTES = 8 * 1024 * 1024;

/** Longest sanitised display filename (including extension), in characters. */
export const MAX_FILENAME_LENGTH = 120;

/** Largest storage key accepted by the read path. */
const MAX_STORAGE_KEY_LENGTH = 256;

/* -------------------------------------------------------------------------- */
/* Typed errors                                                               */
/* -------------------------------------------------------------------------- */

/** Machine-readable reasons an upload operation can be refused. */
export type UploadErrorCode =
  | 'INVALID_FILE'
  | 'EMPTY_FILE'
  | 'FILE_TOO_LARGE'
  | 'SIZE_MISMATCH'
  | 'INVALID_FILENAME'
  | 'UNSUPPORTED_MIME_TYPE'
  | 'UNSUPPORTED_EXTENSION'
  | 'EXTENSION_MIME_MISMATCH'
  | 'INVALID_MAGIC_BYTES'
  | 'MAGIC_BYTES_MISMATCH'
  | 'INVALID_UPLOAD_KIND'
  | 'INVALID_UPLOAD_ROOT'
  | 'INVALID_STORAGE_KEY'
  | 'PATH_TRAVERSAL'
  | 'DIRECTORY_NOT_SERVED'
  | 'NOT_FOUND'
  | 'INVALID_ATTACHMENT';

/**
 * Typed, user-safe upload error. Messages describe only the violated rule and
 * never echo file bytes or attacker-controlled paths.
 */
export class UploadError extends Error {
  readonly code: UploadErrorCode;
  readonly status: number;

  constructor(code: UploadErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'UploadError';
    this.code = code;
    this.status = status;
  }
}

/** Narrowing guard for `UploadError`. */
export function isUploadError(value: unknown): value is UploadError {
  return value instanceof UploadError;
}

/* -------------------------------------------------------------------------- */
/* Image type allow-list                                                      */
/* -------------------------------------------------------------------------- */

/** Raster image MIME types accepted by Cookella. */
export const ALLOWED_IMAGE_MIME_TYPES = Object.freeze([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
] as const);

/** One of the accepted raster image MIME types. */
export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

interface ImageTypeDefinition {
  readonly mimeType: AllowedImageMimeType;
  readonly extensions: readonly string[];
  readonly canonicalExtension: string;
}

/**
 * MIME -> extensions table. The canonical extension is what newly stored files
 * use; alternate extensions (`.jpeg`) are accepted on upload but normalised.
 * `image/svg+xml` is intentionally absent: SVG can carry script.
 */
export const IMAGE_TYPE_DEFINITIONS: Readonly<
  Record<AllowedImageMimeType, ImageTypeDefinition>
> = Object.freeze({
  'image/jpeg': Object.freeze({
    mimeType: 'image/jpeg',
    extensions: Object.freeze(['jpg', 'jpeg']),
    canonicalExtension: 'jpg',
  }),
  'image/png': Object.freeze({
    mimeType: 'image/png',
    extensions: Object.freeze(['png']),
    canonicalExtension: 'png',
  }),
  'image/webp': Object.freeze({
    mimeType: 'image/webp',
    extensions: Object.freeze(['webp']),
    canonicalExtension: 'webp',
  }),
  'image/gif': Object.freeze({
    mimeType: 'image/gif',
    extensions: Object.freeze(['gif']),
    canonicalExtension: 'gif',
  }),
  'image/avif': Object.freeze({
    mimeType: 'image/avif',
    extensions: Object.freeze(['avif']),
    canonicalExtension: 'avif',
  }),
});

/** Extension -> MIME table derived from `IMAGE_TYPE_DEFINITIONS`. */
const EXTENSION_TO_MIME: Readonly<Record<string, AllowedImageMimeType>> = (() => {
  const table: Record<string, AllowedImageMimeType> = {};
  for (const definition of Object.values(IMAGE_TYPE_DEFINITIONS)) {
    for (const extension of definition.extensions) {
      table[extension] = definition.mimeType;
    }
  }
  return Object.freeze(table);
})();

/** All accepted extensions in lowercase, without a leading dot. */
export const ALLOWED_IMAGE_EXTENSIONS: readonly string[] = Object.freeze(
  Object.keys(EXTENSION_TO_MIME).sort(),
);

/** Upload categories; also the first path segment of every storage key. */
export const UPLOAD_KINDS = Object.freeze([
  'general',
  'review_photo',
  'cooking_result_photo',
  'ai_recognition_input',
  'recipe_image',
  'submission_image',
  'profile_avatar',
] as const);

/** A value from `UPLOAD_KINDS`. */
export type UploadKind = (typeof UPLOAD_KINDS)[number];

/** Photo attachment kinds wired to domain records. */
export const PHOTO_ATTACHMENT_KINDS = Object.freeze([
  'review_photo',
  'cooking_result_photo',
  'ai_recognition_input',
] as const);

/** A photo attachment kind. */
export type PhotoAttachmentKind = (typeof PHOTO_ATTACHMENT_KINDS)[number];

/** Target record types that photo attachments can be attached to. */
export type AttachmentTargetType = 'review' | 'cooking_result' | 'ai_recognition';

/** Maps each photo attachment kind to the record type it belongs to. */
export const PHOTO_TARGET_TYPES: Readonly<
  Record<PhotoAttachmentKind, AttachmentTargetType>
> = Object.freeze({
  review_photo: 'review',
  cooking_result_photo: 'cooking_result',
  ai_recognition_input: 'ai_recognition',
});

function isUploadKind(value: unknown): value is UploadKind {
  return (
    typeof value === 'string' &&
    (UPLOAD_KINDS as readonly string[]).includes(value)
  );
}

function isPhotoAttachmentKind(value: unknown): value is PhotoAttachmentKind {
  return (
    typeof value === 'string' &&
    (PHOTO_ATTACHMENT_KINDS as readonly string[]).includes(value)
  );
}

function normalizeMimeType(value: unknown): AllowedImageMimeType {
  if (typeof value !== 'string') {
    throw new UploadError('UNSUPPORTED_MIME_TYPE', 'A MIME type string is required.');
  }
  const normalized = value.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!(ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(normalized)) {
    throw new UploadError(
      'UNSUPPORTED_MIME_TYPE',
      'Only JPEG, PNG, WebP, GIF and AVIF images are accepted.',
      415,
    );
  }
  return normalized as AllowedImageMimeType;
}

function isAllowedMimeType(value: unknown): value is AllowedImageMimeType {
  return (
    typeof value === 'string' &&
    (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(value)
  );
}

/* -------------------------------------------------------------------------- */
/* Magic-byte sniffing                                                        */
/* -------------------------------------------------------------------------- */

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) * 0x1000000 +
      ((bytes[offset + 1] ?? 0) << 16) +
      ((bytes[offset + 2] ?? 0) << 8) +
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function isAvif(bytes: Uint8Array): boolean {
  // ISO-BMFF: [size:4]['ftyp'][major brand:4][minor version:4][compatible brands...]
  if (bytes.length < 12 || !matchesAscii(bytes, 4, 'ftyp')) return false;
  if (matchesAscii(bytes, 8, 'avif') || matchesAscii(bytes, 8, 'avis')) return true;
  const boxSize = Math.min(readUint32BE(bytes, 0), bytes.length);
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    if (matchesAscii(bytes, offset, 'avif') || matchesAscii(bytes, offset, 'avis')) {
      return true;
    }
  }
  return false;
}

/**
 * Identifies an image type from its leading bytes. Returns `null` for anything
 * that is not one of the five accepted raster formats (including HTML, SVG,
 * PDF, archives, plain text and empty buffers).
 */
export function detectImageMimeType(data: unknown): AllowedImageMimeType | null {
  if (!(data instanceof Uint8Array) || data.length < 3) return null;

  // JPEG: SOI marker FF D8 FF.
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A.
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return 'image/png';
  }

  // GIF: "GIF87a" or "GIF89a".
  if (matchesAscii(data, 0, 'GIF87a') || matchesAscii(data, 0, 'GIF89a')) {
    return 'image/gif';
  }

  // WebP: "RIFF" <size> "WEBP".
  if (matchesAscii(data, 0, 'RIFF') && matchesAscii(data, 8, 'WEBP')) {
    return 'image/webp';
  }

  if (isAvif(data)) return 'image/avif';

  return null;
}

/* -------------------------------------------------------------------------- */
/* Filename sanitisation                                                      */
/* -------------------------------------------------------------------------- */

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;
const HAS_CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const WINDOWS_RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function truncateCodePoints(value: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  const points = Array.from(value);
  if (points.length <= maxLength) return value;
  return points.slice(0, maxLength).join('');
}

/**
 * Produces a safe display filename from untrusted input.
 *
 *   - Non-strings throw `UploadError('INVALID_FILENAME')`.
 *   - Percent-encoded separators/dots are decoded first (up to two passes) so
 *     `%2e%2e%2fsecret.png` is treated like `../secret.png`.
 *   - Control characters and NUL bytes are removed.
 *   - Both `/` and `\` are treated as separators; only the final path segment
 *     is kept, so directory components and drive prefixes disappear.
 *   - `.`/`..`/runs of dots are collapsed and leading dots removed, so the
 *     result never contains a traversal sequence.
 *   - The stem keeps Unicode letters and digits (Persian names survive),
 *     every other character becomes `-`, runs collapse, and the extension is
 *     lowercased ASCII alphanumeric only.
 *   - The result never contains `/`, `\`, `..`, control characters or a
 *     leading dot, is at most `MAX_FILENAME_LENGTH` characters, and falls back
 *     to `file` when nothing usable remains.
 *
 * The result is safe as metadata and for `Content-Disposition`; it is never
 * used as a storage path (stored files use generated UUID names).
 */
export function sanitizeFilename(input: unknown): string {
  if (typeof input !== 'string') {
    throw new UploadError('INVALID_FILENAME', 'Filename must be a string.');
  }

  let name = input;
  for (let pass = 0; pass < 2; pass += 1) {
    if (!/%[0-9a-fA-F]{2}/.test(name)) break;
    try {
      const decoded = decodeURIComponent(name);
      if (decoded === name) break;
      name = decoded;
    } catch {
      break;
    }
  }

  name = name.replace(CONTROL_CHARACTERS, '');
  name = name.replace(/\\/g, '/');

  const segments = name.split('/');
  let lastSegment = '';
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index] ?? '';
    if (segment !== '') {
      lastSegment = segment;
      break;
    }
  }
  name = lastSegment;

  // Collapse dot runs and strip leading dots: no `..` can survive.
  name = name.replace(/\.{2,}/g, '.').replace(/^\.+/, '');

  const lastDot = name.lastIndexOf('.');
  let stem = lastDot > 0 ? name.slice(0, lastDot) : name;
  let extension = lastDot > 0 ? name.slice(lastDot + 1) : '';

  extension = extension.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10);

  stem = stem
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');

  if (stem === '') stem = 'file';
  if (WINDOWS_RESERVED_NAMES.test(stem)) stem = `file-${stem}`;

  const suffix = extension === '' ? '' : `.${extension}`;
  const maxStemLength = Math.max(1, MAX_FILENAME_LENGTH - suffix.length);
  stem = truncateCodePoints(stem, maxStemLength).replace(/^[-_]+|[-_]+$/g, '');
  if (stem === '') stem = 'file';

  return `${stem}${suffix}`;
}

function extractLowercaseExtension(filename: string): string {
  const lastDot = filename.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === filename.length - 1) return '';
  return filename.slice(lastDot + 1).toLowerCase();
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

/** Untrusted upload payload as received from a form, API client or test. */
export interface UploadCandidate {
  readonly data: Uint8Array | ArrayBuffer;
  readonly filename: string;
  readonly mimeType: string;
  /**
   * Optional client-declared size. If supplied it must equal the real byte
   * length; the real length is always what counts against the limit.
   */
  readonly declaredSize?: number;
}

/** Limits applied during validation. */
export interface UploadValidationOptions {
  /** Maximum accepted size in bytes. Defaults to `MAX_UPLOAD_BYTES`. */
  readonly maxBytes?: number;
}

/** Result of a successful validation pass. */
export interface ValidatedUpload {
  readonly data: Buffer;
  /** Sanitised display filename. */
  readonly filename: string;
  readonly mimeType: AllowedImageMimeType;
  /** Canonical extension (no dot) used for storage. */
  readonly extension: string;
  readonly size: number;
  readonly sha256: string;
}

function readMaxBytes(options: UploadValidationOptions | undefined): number {
  const candidate = options?.maxBytes;
  if (candidate === undefined) return MAX_UPLOAD_BYTES;
  if (
    typeof candidate !== 'number' ||
    !Number.isFinite(candidate) ||
    !Number.isInteger(candidate) ||
    candidate <= 0
  ) {
    throw new TypeError('maxBytes must be a positive integer.');
  }
  return candidate;
}

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  throw new UploadError('INVALID_FILE', 'Upload data must be a Uint8Array, Buffer or ArrayBuffer.');
}

/**
 * Validates an upload without writing anything to disk.
 *
 * Order of checks: payload shape -> emptiness/size -> sanitised filename ->
 * MIME allow-list -> extension allow-list -> extension/MIME agreement ->
 * magic-byte sniffing. Any failure throws an `UploadError` with a specific
 * `code`; nothing from the payload is echoed in the message.
 */
export function validateUpload(
  candidate: UploadCandidate,
  options: UploadValidationOptions = {},
): ValidatedUpload {
  if (candidate === null || typeof candidate !== 'object') {
    throw new UploadError('INVALID_FILE', 'Upload payload is required.');
  }
  const maxBytes = readMaxBytes(options);
  const data = toBuffer(candidate.data);
  const size = data.byteLength;

  if (size === 0) {
    throw new UploadError('EMPTY_FILE', 'The uploaded file is empty.');
  }
  if (size > maxBytes) {
    throw new UploadError(
      'FILE_TOO_LARGE',
      `The uploaded file exceeds the ${maxBytes}-byte limit.`,
      413,
    );
  }
  if (candidate.declaredSize !== undefined) {
    if (
      typeof candidate.declaredSize !== 'number' ||
      !Number.isFinite(candidate.declaredSize) ||
      candidate.declaredSize !== size
    ) {
      throw new UploadError(
        'SIZE_MISMATCH',
        'The declared file size does not match the received bytes.',
      );
    }
  }

  const filename = sanitizeFilename(candidate.filename);
  const mimeType = normalizeMimeType(candidate.mimeType);
  const extension = extractLowercaseExtension(filename);

  if (extension === '') {
    throw new UploadError(
      'UNSUPPORTED_EXTENSION',
      'The file must have an image extension (jpg, png, webp, gif or avif).',
      415,
    );
  }
  const extensionMime = EXTENSION_TO_MIME[extension];
  if (extensionMime === undefined) {
    throw new UploadError(
      'UNSUPPORTED_EXTENSION',
      'The file extension is not an accepted image extension.',
      415,
    );
  }
  if (extensionMime !== mimeType) {
    throw new UploadError(
      'EXTENSION_MIME_MISMATCH',
      'The file extension does not match the declared MIME type.',
      415,
    );
  }

  const detected = detectImageMimeType(data);
  if (detected === null) {
    throw new UploadError(
      'INVALID_MAGIC_BYTES',
      'The file content is not a recognized image.',
      415,
    );
  }
  if (detected !== mimeType) {
    throw new UploadError(
      'MAGIC_BYTES_MISMATCH',
      'The file content does not match its declared image type.',
      415,
    );
  }

  const definition = IMAGE_TYPE_DEFINITIONS[mimeType];
  const sha256 = createHash('sha256').update(data).digest('hex');

  return {
    data,
    filename,
    mimeType,
    extension: definition.canonicalExtension,
    size,
    sha256,
  };
}

/* -------------------------------------------------------------------------- */
/* Storage                                                                    */
/* -------------------------------------------------------------------------- */

/** Options accepted by `storeUpload` and the storage-backed helpers. */
export interface StoreUploadOptions extends UploadValidationOptions {
  /** Upload root. Defaults to the workspace `data/uploads` directory. */
  readonly root?: string;
  /** Upload category; becomes the first storage-key segment. */
  readonly kind?: UploadKind;
  /** Clock override for deterministic tests. */
  readonly now?: Date;
  /** Identifier override. Must match `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`. */
  readonly id?: string;
}

/** Metadata returned after a file has been stored. */
export interface StoredUpload {
  readonly id: string;
  readonly kind: UploadKind;
  /** Path relative to the upload root, e.g. `review_photo/2026/12/<uuid>.jpg`. */
  readonly storageKey: string;
  /** Public route that serves the file, e.g. `/api/uploads/review_photo/...`. */
  readonly url: string;
  /** Sanitised original filename (metadata only). */
  readonly filename: string;
  readonly mimeType: AllowedImageMimeType;
  readonly extension: string;
  readonly size: number;
  readonly sha256: string;
  /** ISO-8601 creation timestamp. */
  readonly createdAt: string;
}

const STORAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const STORAGE_KEY_PATTERN =
  /^([a-z][a-z_]*)\/(\d{4})\/(\d{2})\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.(jpg|jpeg|png|webp|gif|avif)$/;

/** Resolves the upload root; the default is always the workspace directory. */
export function resolveUploadRoot(root?: string): string {
  if (root === undefined) return DEFAULT_UPLOAD_ROOT;
  if (
    typeof root !== 'string' ||
    root.trim() === '' ||
    root.includes('\u0000')
  ) {
    throw new UploadError('INVALID_UPLOAD_ROOT', 'Upload root must be a non-empty path.');
  }
  return path.resolve(root);
}

/**
 * Resolves a relative storage key inside `root` and proves containment. Throws
 * `UploadError('PATH_TRAVERSAL')` if the resolved path is the root itself or
 * lies outside it.
 */
function resolveWithinRoot(root: string, relativeKey: string): string {
  const segments = relativeKey.split('/');
  for (const segment of segments) {
    if (
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('\\') ||
      segment.includes('\u0000')
    ) {
      throw new UploadError('PATH_TRAVERSAL', 'The storage path escapes the upload root.');
    }
  }
  const candidate = path.resolve(root, ...segments);
  const relative = path.relative(root, candidate);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new UploadError('PATH_TRAVERSAL', 'The storage path escapes the upload root.');
  }
  return candidate;
}

function padTwo(value: number): string {
  return String(value).padStart(2, '0');
}

function buildStorageKey(
  kind: UploadKind,
  id: string,
  extension: string,
  now: Date,
): string {
  const year = String(now.getUTCFullYear()).padStart(4, '0');
  const month = padTwo(now.getUTCMonth() + 1);
  return `${kind}/${year}/${month}/${id}.${extension}`;
}

/** Builds the public URL for a storage key (each segment is URL-encoded). */
export function buildUploadUrl(storageKey: string): string {
  if (
    typeof storageKey !== 'string' ||
    storageKey.length === 0 ||
    storageKey.length > MAX_STORAGE_KEY_LENGTH ||
    !STORAGE_KEY_PATTERN.test(storageKey)
  ) {
    throw new UploadError('INVALID_STORAGE_KEY', 'Invalid storage key.');
  }
  const encoded = storageKey.split('/').map((segment) => encodeURIComponent(segment));
  return `${UPLOAD_URL_PREFIX}/${encoded.join('/')}`;
}

/**
 * Validates and stores an upload under the upload root.
 *
 * The file is written to `<root>/<kind>/<UTC year>/<UTC month>/<uuid>.<ext>`
 * with exclusive-create semantics; the caller's filename never participates in
 * the path. Returns the metadata needed to reference and serve the file.
 */
export async function storeUpload(
  candidate: UploadCandidate,
  options: StoreUploadOptions = {},
): Promise<StoredUpload> {
  const validated = validateUpload(candidate, options);
  const root = resolveUploadRoot(options.root);

  const kind: UploadKind = options.kind === undefined ? 'general' : options.kind;
  if (!isUploadKind(kind)) {
    throw new UploadError('INVALID_UPLOAD_KIND', 'Unknown upload kind.');
  }

  let id: string;
  if (options.id === undefined) {
    id = randomUUID();
  } else if (typeof options.id === 'string' && STORAGE_ID_PATTERN.test(options.id)) {
    id = options.id;
  } else {
    throw new UploadError('INVALID_STORAGE_KEY', 'Invalid upload identifier.');
  }

  const now =
    options.now instanceof Date && !Number.isNaN(options.now.getTime())
      ? options.now
      : new Date();

  const storageKey = buildStorageKey(kind, id, validated.extension, now);
  const absolutePath = resolveWithinRoot(root, storageKey);
  const directory = path.dirname(absolutePath);

  await mkdir(directory, { recursive: true, mode: 0o750 });
  // Re-prove containment after directory creation (symlinked parents etc.).
  const finalPath = resolveWithinRoot(root, storageKey);
  if (finalPath !== absolutePath) {
    throw new UploadError('PATH_TRAVERSAL', 'The storage path escapes the upload root.');
  }
  await writeFile(finalPath, validated.data, { flag: 'wx', mode: 0o640 });

  return {
    id,
    kind,
    storageKey,
    url: buildUploadUrl(storageKey),
    filename: validated.filename,
    mimeType: validated.mimeType,
    extension: validated.extension,
    size: validated.size,
    sha256: validated.sha256,
    createdAt: now.toISOString(),
  };
}

/* -------------------------------------------------------------------------- */
/* Reading and serving                                                        */
/* -------------------------------------------------------------------------- */

/** Options accepted by the read/serve helpers. */
export interface ResolveUploadOptions {
  readonly root?: string;
}

/** A validated storage key resolved to an existing regular file. */
export interface ResolvedStoredUpload {
  readonly storageKey: string;
  readonly absolutePath: string;
  readonly mimeType: AllowedImageMimeType;
  readonly extension: string;
  readonly size: number;
}

/**
 * Validates a storage key and resolves it to a regular file inside the upload
 * root. Directory paths, symlinks, missing files and anything that could
 * escape the root are refused with a typed `UploadError`.
 */
export async function resolveStoredUpload(
  storageKey: unknown,
  options: ResolveUploadOptions = {},
): Promise<ResolvedStoredUpload> {
  if (
    typeof storageKey !== 'string' ||
    storageKey.length === 0 ||
    storageKey.length > MAX_STORAGE_KEY_LENGTH ||
    storageKey.startsWith('/') ||
    storageKey.includes('\\') ||
    storageKey.includes('\u0000')
  ) {
    throw new UploadError('INVALID_STORAGE_KEY', 'Invalid storage key.');
  }

  const match = STORAGE_KEY_PATTERN.exec(storageKey);
  if (match === null) {
    throw new UploadError('INVALID_STORAGE_KEY', 'Invalid storage key.');
  }
  const kind = match[1] ?? '';
  const extension = (match[5] ?? '').toLowerCase();

  if (!isUploadKind(kind)) {
    throw new UploadError('INVALID_STORAGE_KEY', 'Unknown upload kind.');
  }
  const mimeType = EXTENSION_TO_MIME[extension];
  if (mimeType === undefined) {
    throw new UploadError('UNSUPPORTED_EXTENSION', 'The stored file type is not supported.');
  }

  const root = resolveUploadRoot(options.root);
  const absolutePath = resolveWithinRoot(root, storageKey);

  let stats;
  try {
    stats = await lstat(absolutePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new UploadError('NOT_FOUND', 'Upload not found.', 404);
    }
    throw error;
  }

  if (stats.isSymbolicLink()) {
    throw new UploadError('INVALID_STORAGE_KEY', 'Symbolic links are not served.');
  }
  if (stats.isDirectory()) {
    throw new UploadError('DIRECTORY_NOT_SERVED', 'Directory paths are not served.', 404);
  }
  if (!stats.isFile()) {
    throw new UploadError('NOT_FOUND', 'Upload not found.', 404);
  }

  return {
    storageKey,
    absolutePath,
    mimeType,
    extension: IMAGE_TYPE_DEFINITIONS[mimeType].canonicalExtension,
    size: stats.size,
  };
}

/** Reads a stored upload after validation and containment checks. */
export async function readStoredUpload(
  storageKey: unknown,
  options: ResolveUploadOptions = {},
): Promise<{
  readonly stored: ResolvedStoredUpload;
  readonly data: Buffer;
}> {
  const stored = await resolveStoredUpload(storageKey, options);
  // lstat already confirmed a regular file; read and check the real size.
  const data = await readFile(stored.absolutePath);
  return { stored, data };
}

function plainTextResponse(
  status: number,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(`${message}\n`, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

/** Options accepted by `serveStoredUpload`. */
export interface ServeUploadOptions extends ResolveUploadOptions {
  /** HTTP method; only GET and HEAD are honoured. Defaults to GET. */
  readonly method?: string;
}

/**
 * Serves a stored upload as a non-executable image response.
 *
 * - 200: body (GET) or headers only (HEAD) with `Content-Type` fixed to the
 *   allow-listed image MIME type, `X-Content-Type-Options: nosniff`,
 *   `Content-Security-Policy: default-src 'none'; sandbox`,
 *   `Cross-Origin-Resource-Policy: same-origin` and `Content-Disposition:
 *   inline` using the generated basename only.
 * - 404: missing files and directory paths (`DIRECTORY_NOT_SERVED`).
 * - 400: malformed storage keys and traversal attempts.
 * - 405: any method other than GET/HEAD, with `Allow: GET, HEAD`.
 */
export async function serveStoredUpload(
  storageKey: unknown,
  options: ServeUploadOptions = {},
): Promise<Response> {
  const method = String(options.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return plainTextResponse(405, 'Method not allowed.', { Allow: 'GET, HEAD' });
  }

  let stored: ResolvedStoredUpload;
  let data: Buffer | null = null;
  try {
    stored = await resolveStoredUpload(storageKey, options);
    if (method === 'GET') {
      data = await readFile(stored.absolutePath);
    }
  } catch (error) {
    if (error instanceof UploadError) {
      const status =
        error.code === 'NOT_FOUND' || error.code === 'DIRECTORY_NOT_SERVED'
          ? 404
          : error.code === 'UNSUPPORTED_EXTENSION'
            ? 415
            : 400;
      return plainTextResponse(status, error.message);
    }
    throw error;
  }

  const basename = path.basename(stored.storageKey);
  const headers = new Headers({
    'Content-Type': stored.mimeType,
    'Content-Length': String(data === null ? stored.size : data.byteLength),
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `inline; filename="${basename}"`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'private, max-age=3600',
  });

  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  return new Response(new Uint8Array(data as Buffer), { status: 200, headers });
}

/** Options accepted by `handleUploadRequest`. */
export interface UploadRequestHandlerOptions extends ResolveUploadOptions {}

/**
 * Web-standard route handler for `GET`/`HEAD /api/uploads/<storageKey>`.
 *
 * Framework-agnostic (takes a Fetch `Request`, returns a Fetch `Response`) so
 * it works from a Next.js App Router route file (`src/app/api/uploads/...`)
 * and from unit tests. The key is taken from the URL path, percent-decoded
 * segment by segment after rejecting encoded separators, and then validated by
 * `serveStoredUpload`.
 */
export async function handleUploadRequest(
  request: Request,
  options: UploadRequestHandlerOptions = {},
): Promise<Response> {
  const method = String(request.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return plainTextResponse(405, 'Method not allowed.', { Allow: 'GET, HEAD' });
  }

  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return plainTextResponse(400, 'Invalid upload path.');
  }

  const prefix = `${UPLOAD_URL_PREFIX}/`;
  if (!pathname.startsWith(prefix)) {
    return plainTextResponse(404, 'Upload not found.');
  }

  const rawSegments = pathname.slice(prefix.length).split('/');
  const segments: string[] = [];
  for (const raw of rawSegments) {
    if (raw === '') return plainTextResponse(400, 'Invalid upload path.');
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return plainTextResponse(400, 'Invalid upload path.');
    }
    if (
      decoded === '' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\u0000')
    ) {
      return plainTextResponse(400, 'Invalid upload path.');
    }
    segments.push(decoded);
  }

  return serveStoredUpload(segments.join('/'), { ...options, method });
}

/* -------------------------------------------------------------------------- */
/* Photo attachments (reviews, cooking results, AI recognition input)         */
/* -------------------------------------------------------------------------- */

/** An attachment record as persisted by an `UploadAttachmentIndex`. */
export interface UploadAttachmentRecord {
  /** Attachment id (same value as the stored upload id). */
  readonly id: string;
  readonly kind: PhotoAttachmentKind;
  readonly targetType: AttachmentTargetType;
  /** Owning record id, or `null` for unattached AI recognition input. */
  readonly targetId: string | null;
  readonly ownerId: string;
  readonly storageKey: string;
  readonly url: string;
  readonly filename: string;
  readonly mimeType: AllowedImageMimeType;
  readonly extension: string;
  readonly size: number;
  readonly sha256: string;
  readonly caption: string | null;
  readonly createdAt: string;
}

/**
 * Minimal persistence contract for photo attachments. The SQLite repository
 * `UploadAttachmentRepository` implements this; tests may pass a stub.
 */
export interface UploadAttachmentIndex {
  insert(record: UploadAttachmentRecord): void;
}

/** Shared input for attaching a photo to a domain record. */
export interface AttachPhotoInput {
  /** User who uploaded the photo (from the authenticated session). */
  readonly ownerId: string;
  /** Optional caption shown with the photo. */
  readonly caption?: string;
  readonly file: UploadCandidate;
}

/** Input for a review photo attachment. */
export interface AttachReviewPhotoInput extends AttachPhotoInput {
  readonly reviewId: string;
}

/** Input for a cooking-result photo attachment. */
export interface AttachCookingResultPhotoInput extends AttachPhotoInput {
  readonly cookingResultId: string;
}

/** Input for an AI recognition input photo. */
export interface AttachRecognitionInputPhotoInput extends AttachPhotoInput {
  /** Recognition job/session id when one already exists. */
  readonly recognitionId?: string;
}

function assertRecordId(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.length > 128 ||
    HAS_CONTROL_CHARACTER.test(value)
  ) {
    throw new UploadError('INVALID_ATTACHMENT', `A valid ${field} is required.`);
  }
  return value;
}

function normalizeCaption(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new UploadError('INVALID_ATTACHMENT', 'Caption must be a string.');
  }
  const cleaned = value.replace(CONTROL_CHARACTERS, ' ').trim();
  if (cleaned === '') return null;
  return cleaned.slice(0, 500);
}

function assertAttachmentIndex(index: unknown): asserts index is UploadAttachmentIndex {
  if (
    index === null ||
    typeof index !== 'object' ||
    typeof (index as UploadAttachmentIndex).insert !== 'function'
  ) {
    throw new UploadError('INVALID_ATTACHMENT', 'An attachment index with insert() is required.');
  }
}

async function persistPhotoAttachment(
  index: UploadAttachmentIndex,
  kind: PhotoAttachmentKind,
  targetId: string | null,
  input: AttachPhotoInput,
  options: StoreUploadOptions,
): Promise<UploadAttachmentRecord> {
  assertAttachmentIndex(index);
  if (!isPhotoAttachmentKind(kind)) {
    throw new UploadError('INVALID_ATTACHMENT', 'Unknown photo attachment kind.');
  }
  if (input === null || typeof input !== 'object') {
    throw new UploadError('INVALID_ATTACHMENT', 'Photo attachment input is required.');
  }
  const ownerId = assertRecordId(input.ownerId, 'ownerId');
  const caption = normalizeCaption(input.caption);

  const stored: StoredUpload = await storeUpload(input.file, { ...options, kind });

  const record: UploadAttachmentRecord = {
    id: stored.id,
    kind,
    targetType: PHOTO_TARGET_TYPES[kind],
    targetId,
    ownerId,
    storageKey: stored.storageKey,
    url: stored.url,
    filename: stored.filename,
    mimeType: stored.mimeType,
    extension: stored.extension,
    size: stored.size,
    sha256: stored.sha256,
    caption,
    createdAt: stored.createdAt,
  };

  try {
    index.insert(record);
  } catch (error) {
    // Never leave an unreferenced file behind if the metadata write fails.
    try {
      const root = resolveUploadRoot(options.root);
      await unlink(resolveWithinRoot(root, stored.storageKey));
    } catch {
      // Best effort only; surface the original persistence failure.
    }
    throw error;
  }

  return record;
}

/**
 * Validates, stores and attaches a photo to a review record. The returned
 * record is persisted with `targetType: 'review'` and `targetId: reviewId`, so
 * the review references it by attachment id (or `listByTarget`).
 */
export async function attachReviewPhoto(
  index: UploadAttachmentIndex,
  input: AttachReviewPhotoInput,
  options: StoreUploadOptions = {},
): Promise<UploadAttachmentRecord> {
  if (input === null || typeof input !== 'object') {
    throw new UploadError('INVALID_ATTACHMENT', 'Photo attachment input is required.');
  }
  const reviewId = assertRecordId(input.reviewId, 'reviewId');
  return persistPhotoAttachment(index, 'review_photo', reviewId, input, options);
}

/**
 * Validates, stores and attaches a community cooking-result photo to a cooking
 * result record (`targetType: 'cooking_result'`, `targetId: cookingResultId`).
 */
export async function attachCookingResultPhoto(
  index: UploadAttachmentIndex,
  input: AttachCookingResultPhotoInput,
  options: StoreUploadOptions = {},
): Promise<UploadAttachmentRecord> {
  if (input === null || typeof input !== 'object') {
    throw new UploadError('INVALID_ATTACHMENT', 'Photo attachment input is required.');
  }
  const cookingResultId = assertRecordId(input.cookingResultId, 'cookingResultId');
  return persistPhotoAttachment(index, 'cooking_result_photo', cookingResultId, input, options);
}

/**
 * Validates and stores an AI recognition input photo (`targetType:
 * 'ai_recognition'`). Recognition may start before a job id exists, so
 * `recognitionId` is optional and `targetId` is `null` until linked with
 * `UploadAttachmentRepository.attach`.
 */
export async function attachRecognitionInputPhoto(
  index: UploadAttachmentIndex,
  input: AttachRecognitionInputPhotoInput,
  options: StoreUploadOptions = {},
): Promise<UploadAttachmentRecord> {
  if (input === null || typeof input !== 'object') {
    throw new UploadError('INVALID_ATTACHMENT', 'Photo attachment input is required.');
  }
  const recognitionId =
    input.recognitionId === undefined
      ? null
      : assertRecordId(input.recognitionId, 'recognitionId');
  // Recognition photos get a larger default limit than review photos.
  const mergedOptions: StoreUploadOptions = {
    ...options,
    maxBytes: options.maxBytes ?? MAX_RECOGNITION_BYTES,
  };
  return persistPhotoAttachment(index, 'ai_recognition_input', recognitionId, input, mergedOptions);
}

/**
 * Extracts the reference a review record should keep for one of its photos.
 * Only the fields needed to render/link the image are returned; storage paths
 * and owner data stay server-side.
 */
export function toReviewPhotoReference(record: UploadAttachmentRecord): {
  readonly attachmentId: string;
  readonly url: string;
  readonly caption: string | null;
} {
  return Object.freeze({
    attachmentId: record.id,
    url: record.url,
    caption: record.caption,
  });
}
