/**
 * Next.js App Router entry point for the authenticated cookbook area.
 *
 * This file is a thin transport adapter: it resolves the SQLite handle and
 * the session cookie to a user id, then delegates every method to the
 * framework-agnostic `handleCookbookRequest`. All authorization, validation
 * and rendering live in `src/server/domain/cookbook/`.
 *
 * The cookie is read from the standard `Cookie` request header, so no
 * Next-specific session helper is required. Anonymous requests are passed on
 * with `userId: null` and the handler answers 401 UNAUTHORIZED.
 */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  readSessionCookie,
  resolveSessionUserId,
} from '../../../../server/domain/cookbook/auth.ts';
import { DatabaseRecipeCatalog } from '../../../../server/domain/cookbook/catalog.ts';
import { handleCookbookRequest } from '../../../../server/domain/cookbook/routes.ts';
import { CookbookRepository } from '../../../../server/repositories/cookbook.repository.ts';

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
      ? '/cookbook'
      : `/cookbook/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`;

  let userId: string | null = null;
  let db: DatabaseSync | null = null;
  try {
    const file = databasePath();
    mkdirSync(dirname(file), { recursive: true });
    db = new DatabaseSync(file);
    db.exec('PRAGMA foreign_keys = ON');
    const token = readSessionCookie(request.headers.get('cookie'));
    if (token !== null) {
      userId = resolveSessionUserId(db, token);
    }

    const method = request.method.toUpperCase();
    let body: unknown;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') {
      const text = await request.text();
      body = text.trim() === '' ? {} : text;
    }

    const repo = new CookbookRepository(db);
    const result = handleCookbookRequest(
      { method, path, userId, query: url.searchParams, body },
      { repo, catalog: new DatabaseRecipeCatalog(db) },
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
          message: 'The cookbook request could not be completed.',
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
