import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  lstatSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  ALLOWED_IMAGE_EXTENSIONS,
  ALLOWED_IMAGE_MIME_TYPES,
  DEFAULT_UPLOAD_ROOT,
  IMAGE_TYPE_DEFINITIONS,
  MAX_FILENAME_LENGTH,
  MAX_RECOGNITION_BYTES,
  MAX_UPLOAD_BYTES,
  UPLOAD_KINDS,
  UPLOAD_URL_PREFIX,
  UploadError,
  WORKSPACE_ROOT,
  attachCookingResultPhoto,
  attachRecognitionInputPhoto,
  attachReviewPhoto,
  buildUploadUrl,
  detectImageMimeType,
  handleUploadRequest,
  isUploadError,
  readStoredUpload,
  resolveStoredUpload,
  resolveUploadRoot,
  sanitizeFilename,
  serveStoredUpload,
  storeUpload,
  toReviewPhotoReference,
  validateUpload,
} from '../src/server/domain/security/uploads.ts';
import {
  UPLOAD_ATTACHMENTS_TABLE,
  UploadAttachmentRepository,
} from '../src/server/repositories/upload.repository.ts';

/* -------------------------------------------------------------------------- */
/* Fixtures and helpers                                                       */
/* -------------------------------------------------------------------------- */

const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('JFIF-fixture-body'),
  Buffer.alloc(32, 1),
]);

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-body'),
]);

const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(16, 2)]);

const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x20, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP'),
  Buffer.from('VP8 '),
  Buffer.alloc(16, 3),
]);

const AVIF = (() => {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32BE(32, 0);
  bytes.write('ftyp', 4, 'ascii');
  bytes.write('avif', 8, 'ascii');
  bytes.write('mif1', 16, 'ascii');
  return bytes;
})();

const HTML_BYTES = Buffer.from('<!doctype html><script>alert(1)</script>');
const SVG_BYTES = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);
const TEXT_BYTES = Buffer.from('this is definitely not an image');
const PDF_BYTES = Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n');

const VALID_TYPES = [
  { mimeType: 'image/jpeg', extension: 'jpg', alternate: 'jpeg', data: JPEG },
  { mimeType: 'image/png', extension: 'png', data: PNG },
  { mimeType: 'image/webp', extension: 'webp', data: WEBP },
  { mimeType: 'image/gif', extension: 'gif', data: GIF },
  { mimeType: 'image/avif', extension: 'avif', data: AVIF },
];

function candidate(filename, mimeType, data = JPEG, extra = {}) {
  return { filename, mimeType, data, ...extra };
}

function expectUploadError(fn, expectedCode, message = '') {
  assert.throws(
    fn,
    (error) => {
      assert.ok(error instanceof UploadError, `expected UploadError: ${message}`);
      assert.equal(isUploadError(error), true);
      if (expectedCode !== undefined) {
        assert.equal(error.code, expectedCode, `unexpected code: ${message}`);
      }
      return true;
    },
    message,
  );
}

async function expectRejectsUpload(promise, expectedCode, message = '') {
  await assert.rejects(
    promise,
    (error) => {
      assert.ok(error instanceof UploadError, `expected UploadError: ${message}`);
      assert.equal(isUploadError(error), true);
      if (expectedCode !== undefined) {
        assert.equal(error.code, expectedCode, `unexpected code: ${message}`);
      }
      return true;
    },
    message,
  );
}

function makeTempRoot(t, label = 'root') {
  mkdirSync(DEFAULT_UPLOAD_ROOT, { recursive: true });
  const root = mkdtempSync(path.join(DEFAULT_UPLOAD_ROOT, `.test-${label}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.ok(root.startsWith(DEFAULT_UPLOAD_ROOT));
  return root;
}

/** Lists regular files (relative to `dir`) recursively, sorted. */
function listFilesRecursive(dir, base = dir) {
  if (!existsSync(dir)) return [];
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...listFilesRecursive(full, base));
    } else {
      found.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return found.sort();
}

/* -------------------------------------------------------------------------- */
/* Allow-list and magic-byte sniffing                                         */
/* -------------------------------------------------------------------------- */

test('the image allow-list is frozen and excludes executable/SVG types', () => {
  assert.equal(Object.isFrozen(ALLOWED_IMAGE_MIME_TYPES), true);
  assert.equal(Object.isFrozen(ALLOWED_IMAGE_EXTENSIONS), true);
  assert.equal(Object.isFrozen(IMAGE_TYPE_DEFINITIONS), true);
  assert.equal(Object.isFrozen(UPLOAD_KINDS), true);

  assert.deepEqual([...ALLOWED_IMAGE_MIME_TYPES], [
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/avif',
  ]);
  assert.deepEqual([...ALLOWED_IMAGE_EXTENSIONS], ['avif', 'gif', 'jpeg', 'jpg', 'png', 'webp']);

  for (const forbidden of [
    'image/svg+xml',
    'text/html',
    'application/javascript',
    'text/javascript',
    'application/pdf',
    'application/octet-stream',
    'application/x-msdownload',
  ]) {
    assert.equal(ALLOWED_IMAGE_MIME_TYPES.includes(forbidden), false);
  }
  assert.equal(ALLOWED_IMAGE_EXTENSIONS.includes('svg'), false);
  assert.equal(ALLOWED_IMAGE_EXTENSIONS.includes('html'), false);
  assert.equal(ALLOWED_IMAGE_EXTENSIONS.includes('exe'), false);
});

test('detectImageMimeType identifies every accepted format from magic bytes', () => {
  assert.equal(detectImageMimeType(JPEG), 'image/jpeg');
  assert.equal(detectImageMimeType(PNG), 'image/png');
  assert.equal(detectImageMimeType(GIF), 'image/gif');
  assert.equal(detectImageMimeType(WEBP), 'image/webp');
  assert.equal(detectImageMimeType(AVIF), 'image/avif');

  // GIF87a is accepted too.
  assert.equal(detectImageMimeType(Buffer.from('GIF87a-rest')), 'image/gif');

  for (const value of [
    HTML_BYTES,
    SVG_BYTES,
    TEXT_BYTES,
    PDF_BYTES,
    Buffer.from('#!/bin/sh\nrm -rf /'),
    Buffer.alloc(0),
    Buffer.alloc(64, 0),
    null,
    undefined,
    'ffd8ffe0',
    [0xff, 0xd8, 0xff],
  ]) {
    assert.equal(detectImageMimeType(value), null);
  }
  // A truncated header is never enough.
  assert.equal(detectImageMimeType(JPEG.subarray(0, 2)), null);
  assert.equal(detectImageMimeType(PNG.subarray(0, 7)), null);
  // RIFF container without WEBP (e.g. WAV) is rejected.
  assert.equal(
    detectImageMimeType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')])),
    null,
  );
});

/* -------------------------------------------------------------------------- */
/* MIME / extension / magic-byte / size validation                            */
/* -------------------------------------------------------------------------- */

test('validateUpload accepts each allowed image type when MIME, extension and bytes agree', () => {
  for (const fixture of VALID_TYPES) {
    const input = candidate(`photo.${fixture.extension}`, fixture.mimeType, fixture.data);
    const validated = validateUpload(input);
    assert.equal(validated.mimeType, fixture.mimeType);
    assert.equal(validated.extension, fixture.extension);
    assert.equal(validated.filename, `photo.${fixture.extension}`);
    assert.equal(validated.size, fixture.data.byteLength);
    assert.equal(
      validated.sha256,
      createHash('sha256').update(fixture.data).digest('hex'),
    );
    assert.equal(validated.data.equals(fixture.data), true);
  }

  // .jpeg is accepted for image/jpeg and normalised to the canonical .jpg.
  const jpegLong = validateUpload(candidate('holiday.JPEG', 'image/jpeg', JPEG));
  assert.equal(jpegLong.mimeType, 'image/jpeg');
  assert.equal(jpegLong.extension, 'jpg');
  assert.equal(jpegLong.filename, 'holiday.jpeg');

  // MIME parameters and casing are normalised, not trusted verbatim.
  const withParams = validateUpload(candidate('a.png', ' Image/PNG ; charset=binary', PNG));
  assert.equal(withParams.mimeType, 'image/png');

  // FormData/File payloads arrive as ArrayBuffer; a Uint8Array view works too.
  const fromArrayBuffer = validateUpload({
    filename: 'buffered.png',
    mimeType: 'image/png',
    data: new Uint8Array(PNG).buffer,
  });
  assert.equal(fromArrayBuffer.mimeType, 'image/png');
  assert.equal(fromArrayBuffer.data.equals(PNG), true);
  const fromView = validateUpload({
    filename: 'view.png',
    mimeType: 'image/png',
    data: new Uint8Array(PNG),
  });
  assert.equal(fromView.data.equals(PNG), true);
});

test('uploads with mismatched magic bytes are rejected even when extension and MIME claim an image', () => {
  const spoofed = [
    // Script/HTML/text bytes renamed and retyped as an image.
    { name: 'script as png', file: candidate('dish.png', 'image/png', HTML_BYTES), code: 'INVALID_MAGIC_BYTES' },
    { name: 'svg as jpg', file: candidate('dish.jpg', 'image/jpeg', SVG_BYTES), code: 'INVALID_MAGIC_BYTES' },
    { name: 'text as gif', file: candidate('dish.gif', 'image/gif', TEXT_BYTES), code: 'INVALID_MAGIC_BYTES' },
    { name: 'pdf as webp', file: candidate('dish.webp', 'image/webp', PDF_BYTES), code: 'INVALID_MAGIC_BYTES' },
    { name: 'shell as jpeg', file: candidate('dish.jpeg', 'image/jpeg', Buffer.from('#!/bin/sh\n')), code: 'INVALID_MAGIC_BYTES' },
    // Real image bytes, but of a different type than claimed.
    { name: 'png as jpg/jpeg', file: candidate('dish.jpg', 'image/jpeg', PNG), code: 'MAGIC_BYTES_MISMATCH' },
    { name: 'jpeg as png/png', file: candidate('dish.png', 'image/png', JPEG), code: 'MAGIC_BYTES_MISMATCH' },
    { name: 'gif as webp/webp', file: candidate('dish.webp', 'image/webp', GIF), code: 'MAGIC_BYTES_MISMATCH' },
    { name: 'webp as avif/avif', file: candidate('dish.avif', 'image/avif', WEBP), code: 'MAGIC_BYTES_MISMATCH' },
    // Extension and MIME disagree (both individually allowed).
    { name: 'jpeg bytes, .png ext, jpeg MIME', file: candidate('dish.png', 'image/jpeg', JPEG), code: 'EXTENSION_MIME_MISMATCH' },
    { name: 'png bytes, .jpg ext, png MIME', file: candidate('dish.jpg', 'image/png', PNG), code: 'EXTENSION_MIME_MISMATCH' },
    { name: 'gif bytes, .png ext, gif MIME', file: candidate('dish.png', 'image/gif', GIF), code: 'EXTENSION_MIME_MISMATCH' },
  ];

  for (const { name, file, code } of spoofed) {
    expectUploadError(() => validateUpload(file), code, name);
  }

  // Disallowed MIME types and extensions are refused before sniffing.
  expectUploadError(
    () => validateUpload(candidate('dish.svg', 'image/svg+xml', SVG_BYTES)),
    'UNSUPPORTED_MIME_TYPE',
  );
  expectUploadError(
    () => validateUpload(candidate('dish.svg', 'image/png', SVG_BYTES)),
    'UNSUPPORTED_EXTENSION',
  );
  expectUploadError(
    () => validateUpload(candidate('dish.html', 'text/html', HTML_BYTES)),
    'UNSUPPORTED_MIME_TYPE',
  );
  expectUploadError(
    () => validateUpload(candidate('dish.png', 'application/octet-stream', PNG)),
    'UNSUPPORTED_MIME_TYPE',
  );
  expectUploadError(
    () => validateUpload(candidate('dish.exe', 'image/png', PNG)),
    'UNSUPPORTED_EXTENSION',
  );
  expectUploadError(
    () => validateUpload(candidate('dish', 'image/png', PNG)),
    'UNSUPPORTED_EXTENSION',
  );
  expectUploadError(
    () => validateUpload(candidate('dish.png.', 'image/png', PNG)),
    'UNSUPPORTED_EXTENSION',
  );
  expectUploadError(
    () => validateUpload(candidate('dish.png', 'image/png', Buffer.alloc(0))),
    'EMPTY_FILE',
  );
  expectUploadError(
    () => validateUpload(candidate('dish.png', 'image/png', 'not-bytes')),
    'INVALID_FILE',
  );
  expectUploadError(() => validateUpload(null), 'INVALID_FILE');

  // Client-declared size that disagrees with the real payload is refused.
  expectUploadError(
    () => validateUpload(candidate('dish.png', 'image/png', PNG, { declaredSize: 9999 })),
    'SIZE_MISMATCH',
  );
});

test('oversized files are rejected with a typed UploadError and nothing is written', async (t) => {
  const root = makeTempRoot(t, 'oversize');

  // Small policy limit keeps the test fast; the check uses real byte length.
  const justOver = Buffer.concat([JPEG, Buffer.alloc(256, 0)]);
  expectUploadError(
    () => validateUpload(candidate('big.jpg', 'image/jpeg', justOver), { maxBytes: 256 }),
    'FILE_TOO_LARGE',
  );

  try {
    validateUpload(candidate('big.jpg', 'image/jpeg', justOver), { maxBytes: 256 });
    assert.fail('expected oversize rejection');
  } catch (error) {
    assert.ok(error instanceof UploadError, 'oversized upload must throw a typed error');
    assert.equal(error.code, 'FILE_TOO_LARGE');
    assert.equal(error.status, 413);
    assert.equal(isUploadError(error), true);
    assert.equal(error.message.includes('big.jpg'), false, 'message must not echo the filename');
  }

  await expectRejectsUpload(
    storeUpload(candidate('big.jpg', 'image/jpeg', justOver), { root, maxBytes: 256 }),
    'FILE_TOO_LARGE',
  );
  assert.deepEqual(listFilesRecursive(root), [], 'rejected upload must not leave files');

  // A client cannot bypass the limit by lying about the declared size.
  expectUploadError(
    () => validateUpload(candidate('big.jpg', 'image/jpeg', JPEG, { declaredSize: 10 }), { maxBytes: 256 }),
    'SIZE_MISMATCH',
  );

  // Exactly at the limit is accepted.
  const exact = Buffer.concat([JPEG, Buffer.alloc(256 - JPEG.length, 0)]);
  assert.equal(exact.byteLength, 256);
  assert.equal(validateUpload(candidate('exact.jpg', 'image/jpeg', exact), { maxBytes: 256 }).size, 256);

  // The default limit is enforced against real bytes too (MAX_UPLOAD_BYTES + 1).
  const atDefaultLimitPlusOne = Buffer.concat([
    JPEG,
    Buffer.alloc(MAX_UPLOAD_BYTES + 1 - JPEG.length, 0x2a),
  ]);
  assert.equal(atDefaultLimitPlusOne.byteLength, MAX_UPLOAD_BYTES + 1);
  expectUploadError(
    () => validateUpload(candidate('huge.jpg', 'image/jpeg', atDefaultLimitPlusOne)),
    'FILE_TOO_LARGE',
  );
  assert.equal(MAX_UPLOAD_BYTES, 5 * 1024 * 1024);

  // Invalid policy values are programmer errors, not upload errors.
  assert.throws(() => validateUpload(candidate('a.jpg', 'image/jpeg', JPEG), { maxBytes: 0 }), TypeError);
  assert.throws(() => validateUpload(candidate('a.jpg', 'image/jpeg', JPEG), { maxBytes: Number.NaN }), TypeError);
});

/* -------------------------------------------------------------------------- */
/* Filename sanitisation                                                      */
/* -------------------------------------------------------------------------- */

test('sanitizeFilename strips path separators and traversal sequences', () => {
  const cases = [
    ['../../etc/passwd', 'passwd'],
    ['../../../etc/shadow', 'shadow'],
    ['..\\..\\windows\\system32\\evil.png', 'evil.png'],
    ['....//....//evil.png', 'evil.png'],
    ['..%2f..%2fetc%2fpasswd', 'passwd'],
    ['%2e%2e%2f%2e%2e%2fsecret.png', 'secret.png'],
    ['%252e%252e%252fhidden.png', 'hidden.png'],
    ['foo/../../bar/baz.jpg', 'baz.jpg'],
    ['/absolute/path/photo.png', 'photo.png'],
    ['C:\\Users\\me\\My Photo (1).PNG', 'My-Photo-1.png'],
    ['..', 'file'],
    ['.', 'file'],
    ['/', 'file'],
    ['\\', 'file'],
    ['', 'file'],
    ['   ', 'file'],
    ['evil\u0000.png', 'evil.png'],
    ['line\nbreak\r.png', 'linebreak.png'],
    ['photo.png', 'photo.png'],
    ['photo..png', 'photo.png'],
    ['.hidden.png', 'hidden.png'],
    ['CON.png', 'file-CON.png'],
    ['café crème.JPG', 'café-crème.jpg'],
    ['غذای خانگی.png', 'غذای-خانگی.png'],
  ];

  for (const [input, expected] of cases) {
    const result = sanitizeFilename(input);
    assert.equal(result, expected, `sanitizeFilename(${JSON.stringify(input)})`);
    assert.equal(result.includes('/'), false, `no slash in ${result}`);
    assert.equal(result.includes('\\'), false, `no backslash in ${result}`);
    assert.equal(result.includes('..'), false, `no traversal in ${result}`);
    assert.equal(result.startsWith('.'), false, `no leading dot in ${result}`);
    assert.equal(/[\u0000-\u001f\u007f]/.test(result), false, `no control chars in ${result}`);
    assert.ok(result.length > 0 && result.length <= MAX_FILENAME_LENGTH);
  }

  // Long names are truncated while keeping the extension.
  const longName = `${'a'.repeat(500)}.png`;
  const shortened = sanitizeFilename(longName);
  assert.ok(shortened.length <= MAX_FILENAME_LENGTH);
  assert.equal(shortened.endsWith('.png'), true);
  assert.equal(shortened.length, MAX_FILENAME_LENGTH);
  assert.equal(shortened.slice(0, -4), 'a'.repeat(MAX_FILENAME_LENGTH - 4));

  // Non-strings are refused with a typed error rather than coerced.
  for (const bad of [null, undefined, 42, {}, [], true, Symbol('x')]) {
    expectUploadError(() => sanitizeFilename(bad), 'INVALID_FILENAME');
  }
});

/* -------------------------------------------------------------------------- */
/* Storage and containment                                                    */
/* -------------------------------------------------------------------------- */

test('stored files land under the workspace uploads directory only', async (t) => {
  // The default upload root is the workspace's own data/uploads directory.
  assert.equal(WORKSPACE_ROOT, path.resolve(fileURLToPath(new URL('..', import.meta.url))));
  assert.equal(DEFAULT_UPLOAD_ROOT, path.join(WORKSPACE_ROOT, 'data', 'uploads'));
  assert.equal(resolveUploadRoot(), DEFAULT_UPLOAD_ROOT);
  assert.ok(DEFAULT_UPLOAD_ROOT.startsWith(path.join(WORKSPACE_ROOT, 'data')));

  mkdirSync(DEFAULT_UPLOAD_ROOT, { recursive: true });
  const stored = await storeUpload(candidate('../../evil photo.jpg', 'image/jpeg', JPEG), {
    kind: 'review_photo',
    id: '11111111-2222-3333-4444-555555555555',
    now: new Date('2026-12-29T21:00:00.000Z'),
  });

  const absolutePath = path.join(DEFAULT_UPLOAD_ROOT, ...stored.storageKey.split('/'));
  t.after(() => {
    try {
      unlinkSync(absolutePath);
    } catch {
      // already gone
    }
  });

  assert.equal(
    stored.storageKey,
    'review_photo/2026/12/11111111-2222-3333-4444-555555555555.jpg',
  );
  assert.equal(
    stored.url,
    `${UPLOAD_URL_PREFIX}/review_photo/2026/12/11111111-2222-3333-4444-555555555555.jpg`,
  );
  // The attacker-controlled name is sanitised to metadata; the path uses the UUID.
  assert.equal(stored.filename, 'evil-photo.jpg');
  assert.equal(stored.mimeType, 'image/jpeg');
  assert.equal(stored.extension, 'jpg');
  assert.equal(stored.size, JPEG.byteLength);
  assert.equal(stored.sha256, createHash('sha256').update(JPEG).digest('hex'));
  assert.equal(stored.createdAt, '2026-12-29T21:00:00.000Z');
  assert.equal(stored.kind, 'review_photo');

  // The file exists inside the uploads directory and contains exactly the upload.
  assert.ok(absolutePath.startsWith(DEFAULT_UPLOAD_ROOT + path.sep));
  assert.equal(path.relative(DEFAULT_UPLOAD_ROOT, absolutePath).startsWith('..'), false);
  assert.equal(existsSync(absolutePath), true);
  assert.equal(readFileSync(absolutePath).equals(JPEG), true);
  assert.equal(lstatSync(absolutePath).isFile(), true);

  // No file was created outside the uploads directory by the traversal name.
  assert.equal(existsSync(path.join(WORKSPACE_ROOT, 'evil-photo.jpg')), false);
  assert.equal(existsSync(path.join(WORKSPACE_ROOT, '..', 'evil-photo.jpg')), false);

  // A custom root still confines the file to that root.
  const root = makeTempRoot(t, 'custom');
  const custom = await storeUpload(candidate('ok.png', 'image/png', PNG), {
    root,
    kind: 'cooking_result_photo',
  });
  const customPath = path.join(root, ...custom.storageKey.split('/'));
  assert.equal(custom.storageKey.startsWith('cooking_result_photo/'), true);
  assert.ok(customPath.startsWith(root + path.sep));
  assert.equal(readFileSync(customPath).equals(PNG), true);
  assert.deepEqual(listFilesRecursive(root), [custom.storageKey]);

  // Unknown kinds and malformed ids are refused before any directory is made.
  await expectRejectsUpload(
    storeUpload(candidate('ok.png', 'image/png', PNG), { root, kind: '../../etc' }),
    'INVALID_UPLOAD_KIND',
  );
  await expectRejectsUpload(
    storeUpload(candidate('ok.png', 'image/png', PNG), { root, id: '../escape' }),
    'INVALID_STORAGE_KEY',
  );
  assert.deepEqual(listFilesRecursive(root), [custom.storageKey]);
});

test('storage keys that could escape the upload root are refused', async (t) => {
  const root = makeTempRoot(t, 'contain');

  // Build a file outside the upload root that an attacker would like to read.
  const outsideDir = makeTempRoot(t, 'outside');
  const outsideFile = path.join(outsideDir, 'secret.png');
  writeFileSync(outsideFile, PNG);

  const badKeys = [
    '../../etc/passwd',
    '../secret.png',
    'review_photo/../../../secret.png',
    'review_photo/2026/12/../../../secret.png',
    'review_photo/2026/12/../../secret.png',
    '/etc/passwd',
    '/review_photo/2026/12/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png',
    'review_photo\\..\\..\\secret.png',
    'review_photo/2026/12/%2e%2e/%2e%2e/secret.png',
    'review_photo/2026/12/..%2f..%2fsecret.png',
    'review_photo/2026/12/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png\u0000.jpg',
    'review_photo/2026/12/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png/',
    'review_photo/2026/12//aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png',
    './review_photo/2026/12/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png',
    '',
    null,
    undefined,
    42,
    {},
  ];

  for (const key of badKeys) {
    await expectRejectsUpload(
      resolveStoredUpload(key, { root }),
      'INVALID_STORAGE_KEY',
      `resolveStoredUpload(${JSON.stringify(key)})`,
    );
    const response = await serveStoredUpload(key, { root });
    assert.ok(response.status >= 400 && response.status < 500, `serve(${JSON.stringify(key)})`);
    assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal((await response.text()).includes('%PDF'), false);
  }

  // Absolute/relative paths never resolve outside the root through the URL helper.
  for (const key of ['../secret.png', '/etc/passwd', 'review_photo/../../secret.png']) {
    expectUploadError(() => buildUploadUrl(key), 'INVALID_STORAGE_KEY');
  }

  // A syntactically valid key is still resolved relative to the root.
  const outsideRelative = path.relative(root, outsideFile).split(path.sep).join('/');
  await expectRejectsUpload(
    resolveStoredUpload(outsideRelative, { root }),
    'INVALID_STORAGE_KEY',
  );

  // Symlinks inside the uploads tree are refused and never followed.
  const linkDir = path.join(root, 'review_photo', '2026', '12');
  mkdirSync(linkDir, { recursive: true });
  const linkKey = 'review_photo/2026/12/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png';
  symlinkSync(outsideFile, path.join(root, ...linkKey.split('/')));
  await expectRejectsUpload(resolveStoredUpload(linkKey, { root }), 'INVALID_STORAGE_KEY');
  const linkResponse = await serveStoredUpload(linkKey, { root });
  assert.equal(linkResponse.status, 400);
  assert.equal((await linkResponse.text()).includes('PNG'), false);

  // A directory that looks like a valid key is never served.
  const dirKey = 'review_photo/2026/12/bbbbbbbb-cccc-dddd-eeee-ffffffffffff.png';
  mkdirSync(path.join(root, ...dirKey.split('/')), { recursive: true });
  await expectRejectsUpload(resolveStoredUpload(dirKey, { root }), 'DIRECTORY_NOT_SERVED');
  const dirResponse = await serveStoredUpload(dirKey, { root });
  assert.equal(dirResponse.status, 404);
  assert.equal(dirResponse.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(dirResponse.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(existsSync(path.join(root, ...dirKey.split('/'), 'index.html')), false);

  // A missing file inside the root is a 404, not an exception.
  const missingKey = 'general/2026/12/cccccccc-dddd-eeee-ffff-000000000000.jpg';
  await expectRejectsUpload(resolveStoredUpload(missingKey, { root }), 'NOT_FOUND');
  assert.equal((await serveStoredUpload(missingKey, { root })).status, 404);
});

/* -------------------------------------------------------------------------- */
/* Serving handler                                                            */
/* -------------------------------------------------------------------------- */

test('the serving handler sets a non-executable content type and refuses directory paths', async (t) => {
  const root = makeTempRoot(t, 'serve');

  // Every accepted image type is served with its own image content type.
  for (const fixture of VALID_TYPES) {
    const stored = await storeUpload(
      candidate(`../../user photo.${fixture.extension}`, fixture.mimeType, fixture.data),
      { root, kind: 'review_photo' },
    );
    const response = await handleUploadRequest(
      new Request(`http://localhost${stored.url}?filename=evil.html`),
      { root },
    );
    assert.equal(response.status, 200, fixture.mimeType);
    assert.equal(response.headers.get('content-type'), fixture.mimeType);
    assert.equal(
      ALLOWED_IMAGE_MIME_TYPES.includes(response.headers.get('content-type')),
      true,
    );

    // A non-executable content type: never HTML/JS/SVG/octet-stream.
    for (const executable of [
      'text/html',
      'application/xhtml+xml',
      'text/javascript',
      'application/javascript',
      'image/svg+xml',
      'application/octet-stream',
    ]) {
      assert.notEqual(response.headers.get('content-type'), executable);
    }
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.match(response.headers.get('content-disposition') ?? '', /^inline; filename="[A-Za-z0-9._-]+"$/);
    assert.equal(
      (response.headers.get('content-disposition') ?? '').includes('user'),
      false,
      'user filename must not leak into Content-Disposition',
    );
    assert.equal(response.headers.get('content-length'), String(fixture.data.byteLength));
    assert.equal(response.headers.get('cache-control'), 'private, max-age=3600');
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(body.equals(fixture.data), true);

    // HEAD returns the same headers without a body.
    const head = await handleUploadRequest(
      new Request(`http://localhost${stored.url}`, { method: 'HEAD' }),
      { root },
    );
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-type'), fixture.mimeType);
    assert.equal(head.headers.get('content-length'), String(fixture.data.byteLength));
    assert.equal((await head.arrayBuffer()).byteLength, 0);
  }

  const stored = await storeUpload(candidate('photo.png', 'image/png', PNG), {
    root,
    kind: 'review_photo',
    id: 'dddddddd-eeee-ffff-0000-111111111111',
    now: new Date('2026-06-15T10:00:00.000Z'),
  });
  const serveUrl = `http://localhost${stored.url}`;

  // Directory path with a valid-looking key is refused with 404 and no body.
  const directoryKey = 'review_photo/2026/06/eeeeeeee-ffff-0000-1111-222222222222.png';
  mkdirSync(path.join(root, ...directoryKey.split('/')), { recursive: true });
  const directoryResponse = await handleUploadRequest(
    new Request(`http://localhost${UPLOAD_URL_PREFIX}/${directoryKey}`),
    { root },
  );
  assert.equal(directoryResponse.status, 404);
  assert.equal(directoryResponse.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(directoryResponse.headers.get('x-content-type-options'), 'nosniff');
  assert.match(await directoryResponse.text(), /Directory paths are not served/i);

  // Directory-like URLs and malformed segments are rejected.
  for (const url of [
    `http://localhost${UPLOAD_URL_PREFIX}/review_photo/2026/06/`,
    `http://localhost${UPLOAD_URL_PREFIX}/`,
    `http://localhost${UPLOAD_URL_PREFIX}//review_photo/2026/06/${stored.id}.png`,
    `http://localhost${UPLOAD_URL_PREFIX}/review_photo%2F2026%2F06%2F${stored.id}.png`,
    `http://localhost${UPLOAD_URL_PREFIX}/review_photo%5C..%5Creview_photo%5C${stored.id}.png`,
    `http://localhost${UPLOAD_URL_PREFIX}/${encodeURIComponent('..')}/${encodeURIComponent('..')}/package.json`,
  ]) {
    const response = await handleUploadRequest(new Request(url), { root });
    assert.ok(response.status === 400 || response.status === 404, `${url} -> ${response.status}`);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const body = await response.text();
    assert.equal(body.includes('"dependencies"'), false, 'must never expose workspace files');
  }

  // Raw dot segments are normalised by URL parsing and must not escape the route.
  const rawTraversal = await handleUploadRequest(
    new Request('http://localhost/api/uploads/../../package.json'),
    { root },
  );
  assert.equal(rawTraversal.status, 404);

  // An SVG or HTML file dropped into the uploads tree is never served.
  const hostileDir = path.join(root, 'general', '2026', '06');
  mkdirSync(hostileDir, { recursive: true });
  writeFileSync(path.join(hostileDir, 'ffffffff-0000-1111-2222-333333333333.svg'), SVG_BYTES);
  writeFileSync(path.join(hostileDir, 'ffffffff-0000-1111-2222-333333333333.html'), HTML_BYTES);
  for (const name of [
    'ffffffff-0000-1111-2222-333333333333.svg',
    'ffffffff-0000-1111-2222-333333333333.html',
  ]) {
    const response = await handleUploadRequest(
      new Request(`http://localhost${UPLOAD_URL_PREFIX}/general/2026/06/${name}`),
      { root },
    );
    assert.ok(response.status >= 400, name);
    assert.notEqual(response.headers.get('content-type'), 'image/svg+xml');
    assert.notEqual(response.headers.get('content-type'), 'text/html');
  }

  // Only GET and HEAD are served.
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const response = await handleUploadRequest(new Request(serveUrl, { method }), { root });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'GET, HEAD');
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  const wrongPrefix = await handleUploadRequest(
    new Request(`http://localhost/static/review_photo/2026/06/${stored.id}.png`),
    { root },
  );
  assert.equal(wrongPrefix.status, 404);

  // Direct domain helpers agree with the handler.
  const direct = await serveStoredUpload(stored.storageKey, { root, method: 'GET' });
  assert.equal(direct.status, 200);
  assert.equal(direct.headers.get('content-type'), 'image/png');
  const { stored: resolved, data } = await readStoredUpload(stored.storageKey, { root });
  assert.equal(resolved.mimeType, 'image/png');
  assert.equal(data.equals(PNG), true);
  assert.equal(resolved.absolutePath.startsWith(root + path.sep), true);

  // Serving through the Next.js route module uses the same hardened handler
  // with the default workspace upload root.
  const routeModule = await import('../src/app/api/uploads/[...key]/route.ts');
  assert.equal(typeof routeModule.GET, 'function');
  assert.equal(typeof routeModule.HEAD, 'function');
  mkdirSync(DEFAULT_UPLOAD_ROOT, { recursive: true });
  const rootStored = await storeUpload(candidate('route-check.png', 'image/png', PNG), {
    kind: 'review_photo',
  });
  const rootStoredPath = path.join(DEFAULT_UPLOAD_ROOT, ...rootStored.storageKey.split('/'));
  t.after(() => {
    try {
      unlinkSync(rootStoredPath);
    } catch {
      // already gone
    }
  });
  const routeUrl = `http://localhost${rootStored.url}`;
  const routeResponse = await routeModule.GET(new Request(routeUrl));
  assert.equal(routeResponse.status, 200);
  assert.equal(routeResponse.headers.get('content-type'), 'image/png');
  assert.equal(routeResponse.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(Buffer.from(await routeResponse.arrayBuffer()).equals(PNG), true);
  const routeHead = await routeModule.HEAD(new Request(routeUrl, { method: 'HEAD' }));
  assert.equal(routeHead.status, 200);
  assert.equal(routeHead.headers.get('content-type'), 'image/png');
  assert.equal((await routeHead.arrayBuffer()).byteLength, 0);
});

/* -------------------------------------------------------------------------- */
/* Photo attachments: reviews, cooking results, AI recognition input         */
/* -------------------------------------------------------------------------- */

test('a review photo attachment can be stored and referenced by the review record', async (t) => {
  const root = makeTempRoot(t, 'review');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const repo = new UploadAttachmentRepository(db);

  // Table created idempotently by the repository.
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(UPLOAD_ATTACHMENTS_TABLE);
  assert.equal(table?.name, UPLOAD_ATTACHMENTS_TABLE);
  assert.doesNotThrow(() => new UploadAttachmentRepository(db));

  const reviewId = 'review-101';
  const photo = await attachReviewPhoto(
    repo,
    {
      reviewId,
      ownerId: 'user-42',
      caption: '  My first try\u0000  ',
      file: candidate('../../My Result.JPG', 'image/jpeg', JPEG),
    },
    { root, now: new Date('2026-12-29T12:00:00.000Z') },
  );

  assert.equal(photo.kind, 'review_photo');
  assert.equal(photo.targetType, 'review');
  assert.equal(photo.targetId, reviewId);
  assert.equal(photo.ownerId, 'user-42');
  assert.equal(photo.filename, 'My-Result.jpg');
  assert.equal(photo.mimeType, 'image/jpeg');
  assert.equal(photo.extension, 'jpg');
  assert.equal(photo.size, JPEG.byteLength);
  assert.equal(photo.sha256, createHash('sha256').update(JPEG).digest('hex'));
  assert.equal(photo.caption, 'My first try');
  assert.equal(photo.createdAt, '2026-12-29T12:00:00.000Z');
  assert.equal(photo.storageKey.startsWith('review_photo/2026/12/'), true);
  assert.equal(photo.url, `${UPLOAD_URL_PREFIX}/${photo.storageKey}`);

  // Metadata was persisted and can be looked up by id and by its review target.
  assert.deepEqual(repo.findById(photo.id), photo);
  const forReview = repo.listByTarget('review', reviewId);
  assert.equal(forReview.length, 1);
  assert.deepEqual(forReview[0], photo);

  // The review record references the stored photo by attachment id and URL.
  const reviewRecord = {
    id: reviewId,
    recipeId: 'recipe-7',
    rating: 5,
    photos: [],
  };
  reviewRecord.photos = repo
    .listByTarget('review', reviewRecord.id)
    .map(toReviewPhotoReference);
  assert.equal(reviewRecord.photos.length, 1);
  assert.deepEqual(reviewRecord.photos[0], {
    attachmentId: photo.id,
    url: photo.url,
    caption: 'My first try',
  });
  assert.equal(Object.isFrozen(reviewRecord.photos[0]), true);
  assert.equal('storageKey' in reviewRecord.photos[0], false);

  // Following the reference serves the actual bytes through the route handler.
  const response = await handleUploadRequest(
    new Request(`http://localhost${reviewRecord.photos[0].url}`),
    { root },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(Buffer.from(await response.arrayBuffer()).equals(JPEG), true);

  // The stored file is inside the uploads root and no traversal path was used.
  const storedPath = path.join(root, ...photo.storageKey.split('/'));
  assert.ok(storedPath.startsWith(root + path.sep));
  assert.equal(readFileSync(storedPath).equals(JPEG), true);

  // A second photo on the same review is linked alongside the first.
  const second = await attachReviewPhoto(
    repo,
    {
      reviewId,
      ownerId: 'user-42',
      file: candidate('crumb-shot.png', 'image/png', PNG),
    },
    { root },
  );
  const both = repo.listByTarget('review', reviewId);
  assert.equal(both.length, 2);
  assert.deepEqual(both.map((row) => row.id).sort(), [photo.id, second.id].sort());
  assert.equal(repo.listByTarget('review', 'another-review').length, 0);

  // Rejected files never create a row or an orphan file.
  const rowsBefore = db.prepare(`SELECT COUNT(*) AS count FROM ${UPLOAD_ATTACHMENTS_TABLE}`).get().count;
  const filesBefore = listFilesRecursive(root);
  await expectRejectsUpload(
    attachReviewPhoto(
      repo,
      {
        reviewId: 'review-102',
        ownerId: 'user-42',
        file: candidate('spoofed.png', 'image/png', HTML_BYTES),
      },
      { root },
    ),
    'INVALID_MAGIC_BYTES',
  );
  await expectRejectsUpload(
    attachReviewPhoto(
      repo,
      {
        reviewId: 'review-102',
        ownerId: 'user-42',
        file: candidate('huge.jpg', 'image/jpeg', Buffer.concat([JPEG, Buffer.alloc(600, 0)])),
      },
      { root, maxBytes: 256 },
    ),
    'FILE_TOO_LARGE',
  );
  assert.equal(
    db.prepare(`SELECT COUNT(*) AS count FROM ${UPLOAD_ATTACHMENTS_TABLE}`).get().count,
    rowsBefore,
  );
  assert.deepEqual(listFilesRecursive(root), filesBefore);

  // Missing identifiers and bad captions are typed errors too.
  await expectRejectsUpload(
    attachReviewPhoto(repo, { reviewId: '', ownerId: 'user-42', file: candidate('a.png', 'image/png', PNG) }, { root }),
    'INVALID_ATTACHMENT',
  );
  await expectRejectsUpload(
    attachReviewPhoto(repo, { reviewId: 'r', ownerId: '', file: candidate('a.png', 'image/png', PNG) }, { root }),
    'INVALID_ATTACHMENT',
  );
  await expectRejectsUpload(
    attachReviewPhoto(
      repo,
      { reviewId: 'r', ownerId: 'user-42', caption: 123, file: candidate('a.png', 'image/png', PNG) },
      { root },
    ),
    'INVALID_ATTACHMENT',
  );

  // Deleting the attachment row is scoped to that id.
  assert.equal(repo.delete(photo.id), true);
  assert.equal(repo.findById(photo.id), null);
  assert.equal(repo.delete(photo.id), false);
  assert.equal(repo.listByTarget('review', reviewId).length, 1);
});

test('cooking-result and AI-recognition photos are stored with their target records', async (t) => {
  const root = makeTempRoot(t, 'attach');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const repo = new UploadAttachmentRepository(db);

  // Cooking result photo.
  const cooked = await attachCookingResultPhoto(
    repo,
    {
      cookingResultId: 'cook-9',
      ownerId: 'user-7',
      caption: 'Crisp crust',
      file: candidate('result.png', 'image/png', PNG),
    },
    { root },
  );
  assert.equal(cooked.kind, 'cooking_result_photo');
  assert.equal(cooked.targetType, 'cooking_result');
  assert.equal(cooked.targetId, 'cook-9');
  assert.equal(cooked.caption, 'Crisp crust');
  assert.equal(repo.listByTarget('cooking_result', 'cook-9').length, 1);
  const cookedResponse = await handleUploadRequest(new Request(`http://localhost${cooked.url}`), { root });
  assert.equal(cookedResponse.status, 200);
  assert.equal(cookedResponse.headers.get('content-type'), 'image/png');

  // AI recognition input without an existing job id: stored unattached, then linked.
  const recognition = await attachRecognitionInputPhoto(
    repo,
    {
      ownerId: 'user-8',
      file: candidate('fridge.webp', 'image/webp', WEBP),
    },
    { root },
  );
  assert.equal(recognition.kind, 'ai_recognition_input');
  assert.equal(recognition.targetType, 'ai_recognition');
  assert.equal(recognition.targetId, null);
  assert.equal(repo.listByTarget('ai_recognition', 'job-77').length, 0);
  assert.equal(repo.attach(recognition.id, 'ai_recognition', 'job-77'), true);
  assert.equal(repo.attach('unknown-id', 'ai_recognition', 'job-77'), false);
  const linked = repo.listByTarget('ai_recognition', 'job-77');
  assert.equal(linked.length, 1);
  assert.equal(linked[0].id, recognition.id);
  const recognitionResponse = await handleUploadRequest(new Request(`http://localhost${recognition.url}`), { root });
  assert.equal(recognitionResponse.status, 200);
  assert.equal(recognitionResponse.headers.get('content-type'), 'image/webp');

  // AI recognition input created with a known job id is attached immediately.
  const recognitionWithJob = await attachRecognitionInputPhoto(
    repo,
    {
      recognitionId: 'job-88',
      ownerId: 'user-8',
      file: candidate('dish.jpg', 'image/jpeg', JPEG),
    },
    { root },
  );
  assert.equal(recognitionWithJob.targetId, 'job-88');
  assert.deepEqual(repo.listByTarget('ai_recognition', 'job-88').map((row) => row.id), [recognitionWithJob.id]);

  // Recognition photos use the larger default limit; an explicit policy still wins.
  assert.ok(MAX_RECOGNITION_BYTES > MAX_UPLOAD_BYTES);
  await expectRejectsUpload(
    attachRecognitionInputPhoto(
      repo,
      { ownerId: 'user-8', file: candidate('big.jpg', 'image/jpeg', Buffer.concat([JPEG, Buffer.alloc(256, 0)])) },
      { root, maxBytes: 128 },
    ),
    'FILE_TOO_LARGE',
  );

  // Owner lookup returns every photo that owner uploaded.
  assert.deepEqual(
    repo.listByOwner('user-8').map((row) => row.id).sort(),
    [recognition.id, recognitionWithJob.id].sort(),
  );
  assert.deepEqual(repo.listByOwner('nobody'), []);

  // If metadata persistence fails, the stored file is cleaned up.
  const filesBefore = listFilesRecursive(root);
  const failingIndex = {
    insert() {
      throw new Error('metadata store unavailable');
    },
  };
  await assert.rejects(
    attachReviewPhoto(
      failingIndex,
      { reviewId: 'review-500', ownerId: 'user-9', file: candidate('orphan.png', 'image/png', PNG) },
      { root },
    ),
    /metadata store unavailable/,
  );
  assert.deepEqual(listFilesRecursive(root), filesBefore, 'failed insert must not leave an orphan file');

  // An index without insert() is rejected before any file is written.
  await expectRejectsUpload(
    attachReviewPhoto(
      {},
      { reviewId: 'review-501', ownerId: 'user-9', file: candidate('orphan.png', 'image/png', PNG) },
      { root },
    ),
    'INVALID_ATTACHMENT',
  );
  assert.deepEqual(listFilesRecursive(root), filesBefore);
});
