/**
 * Next.js App Router entry point for the moderator editorial API.
 *
 * Thin transport adapter: resolves the SQLite handle and the session cookie
 * to a user id, then delegates every method to the framework-agnostic
 * `handleModerationRequest`. Authorization, workflow enforcement, reviewer
 * assignment, localized notifications and audit logging live in
 * `src/server/domain/moderation/` and the repositories it uses.
 */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  readSessionCookie,
  resolveSessionUserId,
} from '../../../../server/domain/cookbook/auth.ts';
import { handleModerationRequest } from '../../../../server/domain/moderation/routes.ts';

export const dynamic = 'force-dynamic';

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

async function dispatch(request: Request, context: RouteContext): Promise<Response> {
  const { segments = [] } = await context.params;
  const url = new URL(request.url);
  const path =
    segments.length === 0
      ? '/moderation'
      : `/moderation/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`;

  let db: DatabaseSync | null = null;
  try {
    const file = databasePath();
    mkdirSync(dirname(file), { recursive: true });
    db = new DatabaseSync(file);
    db.exec('PRAGMA foreign_keys = ON');
    const userId = resolveSessionUserId(
      db,
      readSessionCookie(request.headers.get('cookie')),
    );

    const method = request.method.toUpperCase();
    let body: unknown;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') {
      body = await request.text();
    }

    const result = handleModerationRequest(
      {
        method,
        path,
        userId,
        query: url.searchParams,
        body,
        headers: { 'accept-language': request.headers.get('accept-language') ?? undefined },
      },
      { db },
    );
    return new Response(result.body, {
      status: result.status,
      headers: result.headers,
    });
  } catch {
    // Do not leak database or stack details to the client.
    return new Response(
      JSON.stringify({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'The moderation request could not be completed.',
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
