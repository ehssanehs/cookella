/**
 * Next.js App Router entry point for the shopping-list management surface.
 *
 * Thin transport adapter: resolves the SQLite handle and the session cookie
 * to a user id, then delegates every method to the framework-agnostic
 * `handleShoppingRequest`. Authorization, validation, aggregation and
 * rendering live in `src/server/domain/shopping/` and
 * `src/server/repositories/shopping.repository.ts`.
 */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  readSessionCookie,
  resolveSessionUserId,
} from '../../../../server/domain/cookbook/auth.ts';
import { handleShoppingRequest } from '../../../../server/domain/shopping/routes.ts';
import { ShoppingRepository } from '../../../../server/repositories/shopping.repository.ts';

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
      ? '/shopping-lists'
      : `/shopping-lists/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`;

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

    const repo = new ShoppingRepository(db);
    const result = handleShoppingRequest(
      {
        method,
        path,
        userId,
        query: url.searchParams,
        body,
        headers: { accept: request.headers.get('accept') ?? undefined },
      },
      { repo },
    );
    return new Response(result.body, {
      status: result.status,
      headers: result.headers,
    });
  } catch {
    return new Response(
      JSON.stringify({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'The shopping-list request could not be completed.',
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

export async function PATCH(request: Request, context: RouteContext): Promise<Response> {
  return dispatch(request, context);
}

export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  return dispatch(request, context);
}
