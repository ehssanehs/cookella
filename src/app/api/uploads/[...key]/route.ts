/**
 * Next.js App Router route handler for stored uploads:
 *
 *   GET|HEAD /api/uploads/<kind>/<yyyy>/<mm>/<uuid>.<ext>
 *
 * All validation and response hardening lives in
 * `handleUploadRequest` (upload safety domain): only GET/HEAD are allowed,
 * storage keys are pattern-checked and contained in the uploads root,
 * directories and symlinks are refused, and successful responses always carry
 * an allow-listed image content type with `nosniff` and a restrictive CSP.
 * No user-supplied content type, extension or path segment is trusted.
 */
import { handleUploadRequest } from '../../../../server/domain/security/uploads.ts';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleUploadRequest(request);
}

export async function HEAD(request: Request): Promise<Response> {
  return handleUploadRequest(request);
}
