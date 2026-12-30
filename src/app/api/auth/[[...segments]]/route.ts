/**
 * Next.js App Router entry point for the account API.
 *
 * Thin transport adapter: opens the configured SQLite database, extracts the
 * session cookie, request body and client identity, then delegates every
 * method to the framework-agnostic `handleAuthRequest`. Validation, password
 * hashing, session issuance/revocation, recovery-token outbox writes and
 * localized errors live in `src/server/domain/auth/`.
 *
 * A single process-wide `RateLimiter` instance keeps login/registration
 * buckets consistent across requests handled by this server process.
 */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { handleAuthRequest } from '../../../../server/domain/auth/routes.ts';
import { RateLimiter } from '../../../../server/domain/security/rate-limit.ts';

export const dynamic = 'force-dynamic';

const limiter = new RateLimiter();

function databasePath(): string {
  const configured = process.env.COOKELLA_DB;
  if (typeof configured === 'string' && configured.trim() !== '') {
    return resolve(configured);
  }
  return resolve(process.cwd(), 'data', 'cookella.db');
}

interface RouteContext {
  params: Promise<{ segments?: string[] }>;
}

function clientKeyFrom(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (typeof forwarded === 'string' && forwarded.trim() !== '') {
    return forwarded.split(',')[0]!.trim();
  }
  const realIp = request.headers.get('x-real-ip');
  if (typeof realIp === 'string' && realIp.trim() !== '') return realIp.trim();
  return 'unknown-client';
}

async function dispatch(request: Request, context: RouteContext): Promise<Response> {
  const { segments = [] } = await context.params;
  const url = new URL(request.url);
  const path =
    segments.length === 0
      ? '/auth'
      : `/auth/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`;

  let db: DatabaseSync | null = null;
  try {
    const file = databasePath();
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    db = new DatabaseSync(file);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');

    const method = request.method.toUpperCase();
    let body: unknown;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') {
      body = await request.text();
    }

    const result = handleAuthRequest(
      {
        method,
        path,
        body,
        cookie: request.headers.get('cookie'),
        headers: {
          'accept-language': request.headers.get('accept-language') ?? undefined,
          'user-agent': request.headers.get('user-agent') ?? undefined,
        },
        clientKey: clientKeyFrom(request),
        locale: url.searchParams.get('locale'),
      },
      { db, limiter },
    );

    return new Response(result.body, {
      status: result.status,
      headers: result.headers,
    });
  } catch {
    // Do not leak database, stack or credential details to the client.
    return new Response(
      JSON.stringify({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          messageKey: 'auth.error.internal',
          message: 'Something went wrong on our side. Please try again.',
        },
      }),
      {
        status: 500,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      },
    );
  } finally {
    db?.close();
  }
}

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  return dispatch(request, context);
}

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  return dispatch(request, context);
}

export async function PUT(request: Request, context: RouteContext): Promise<Response> {
  return dispatch(request, context);
}

export async function PATCH(request: Request, context: RouteContext): Promise<Response> {
  return dispatch(request, context);
}

export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  return dispatch(request, context);
}
