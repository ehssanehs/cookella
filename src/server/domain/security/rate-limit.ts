/**
 * In-memory token-bucket rate limiting for Cookella.
 *
 * Every protected action (login, registration, recipe submission, comment and
 * AI calls) is guarded by two independent buckets:
 *
 *  - a **client** bucket keyed by the caller's network identity (for example
 *    the left-most `X-Forwarded-For` address), which stops one machine from
 *    hammering an endpoint from many accounts;
 *  - an **account** bucket keyed by the authenticated account (or, before
 *    login, a stable e-mail/identifier derived key), which stops one account
 *    from hammering an endpoint from many machines.
 *
 * Buckets are isolated by `(scope, endpoint, key)`: exhausting the login
 * bucket for client A never affects client B, the account bucket, or the
 * comment endpoint. A request is allowed only when every bucket it touches
 * has enough tokens; a rejected request debits none of them.
 *
 * Each bucket holds a floating-point token count that refills continuously at
 * `capacity / windowSeconds` tokens per second up to `capacity`. Time is read
 * exclusively through an injected `now` function (epoch milliseconds), so
 * tests can advance a simulated clock without sleeping. The module is
 * dependency-free, performs no I/O and makes no network calls.
 *
 * Rejections surface as a typed `RateLimitError` (code `RATE_LIMITED`, status
 * 429, `retryAfterSeconds`) and `rateLimitErrorResponse` renders it as a
 * JSON `Response` carrying `Retry-After` and `RateLimit-*` headers.
 */

/* -------------------------------------------------------------------------- */
/* Types and configuration                                                    */
/* -------------------------------------------------------------------------- */

/** Endpoints protected by the limiter, in stable order. */
export const RATE_LIMIT_ENDPOINTS = Object.freeze([
  'login',
  'registration',
  'submission',
  'comment',
  'ai',
] as const);

export type RateLimitEndpoint = (typeof RATE_LIMIT_ENDPOINTS)[number];

/** Which dimension a bucket belongs to. */
export const RATE_LIMIT_SCOPES = Object.freeze(['client', 'account'] as const);

export type RateLimitScope = (typeof RATE_LIMIT_SCOPES)[number];

/** One token bucket's shape: burst size and continuous refill rate. */
export interface BucketPolicy {
  /** Maximum number of tokens the bucket can hold (burst size). */
  readonly capacity: number;
  /** Tokens added per second, capped at `capacity`. */
  readonly refillPerSecond: number;
}

/** Client and account policies for one endpoint. */
export interface EndpointPolicy {
  readonly client: BucketPolicy;
  readonly account: BucketPolicy;
}

export type RateLimitPolicy = Readonly<Record<RateLimitEndpoint, EndpointPolicy>>;

export type RateLimitPolicyOverrides = Partial<
  Record<RateLimitEndpoint, { client?: Partial<BucketPolicy>; account?: Partial<BucketPolicy> }>
>;

/** Builds a bucket policy that refills fully over `windowSeconds`. */
export function bucketPolicy(capacity: number, windowSeconds: number): BucketPolicy {
  if (!Number.isFinite(capacity) || capacity < 1) {
    throw new RangeError('Bucket capacity must be a number >= 1.');
  }
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    throw new RangeError('Bucket windowSeconds must be a number > 0.');
  }
  return Object.freeze({ capacity, refillPerSecond: capacity / windowSeconds });
}

/**
 * Default policies. Values are deliberately generous for ordinary people and
 * tight for automation:
 *
 *  - login:        10 attempts/min per client, 5 per 5 min per account
 *  - registration: 5 per 10 min per client, 3 per hour per account key
 *  - submission:   5 per 10 min per client, 3 per hour per account
 *  - comment:      20 per minute per client, 10 per minute per account
 *  - ai:           10 per minute per client, 5 per 10 min per account
 */
export const DEFAULT_RATE_LIMIT_POLICY: RateLimitPolicy = Object.freeze({
  login: Object.freeze({
    client: bucketPolicy(10, 60),
    account: bucketPolicy(5, 300),
  }),
  registration: Object.freeze({
    client: bucketPolicy(5, 600),
    account: bucketPolicy(3, 3600),
  }),
  submission: Object.freeze({
    client: bucketPolicy(5, 600),
    account: bucketPolicy(3, 3600),
  }),
  comment: Object.freeze({
    client: bucketPolicy(20, 60),
    account: bucketPolicy(10, 60),
  }),
  ai: Object.freeze({
    client: bucketPolicy(10, 60),
    account: bucketPolicy(5, 600),
  }),
}) as RateLimitPolicy;

/** Identity keys a single request is charged against. */
export interface RateLimitKeys {
  clientKey?: string | null;
  accountKey?: string | null;
}

/** Result of a single limiter evaluation. */
export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly endpoint: RateLimitEndpoint;
  /** The bucket that limited the request (rejected) or is closest to empty. */
  readonly scope: RateLimitScope | null;
  /** Internal bucket identifier; never sent to clients. */
  readonly limitKey: string | null;
  readonly limit: number;
  readonly remaining: number;
  /** Whole seconds until the request would succeed again; 0 when allowed. */
  readonly retryAfterSeconds: number;
  /** Whole seconds until the reported bucket is full again. */
  readonly resetAfterSeconds: number;
  /** ISO instant at which the reported bucket is full again. */
  readonly resetAt: string | null;
  readonly cost: number;
}

/* -------------------------------------------------------------------------- */
/* Errors and HTTP rendering                                                  */
/* -------------------------------------------------------------------------- */

export const RATE_LIMITED_CODE = 'RATE_LIMITED' as const;
export const RATE_LIMITED_STATUS = 429 as const;

/** Typed error raised by `RateLimiter.enforce` when a bucket is exhausted. */
export class RateLimitError extends Error {
  readonly code = RATE_LIMITED_CODE;
  readonly status = RATE_LIMITED_STATUS;
  readonly decision: RateLimitDecision;
  readonly endpoint: RateLimitEndpoint;
  readonly scope: RateLimitScope;
  readonly limitKey: string;
  readonly limit: number;
  readonly remaining = 0 as const;
  readonly retryAfterSeconds: number;
  readonly resetAt: string;
  readonly resetAfterSeconds: number;

  constructor(decision: RateLimitDecision) {
    const scope = decision.scope ?? 'client';
    const retryAfterSeconds = Math.max(1, Math.ceil(decision.retryAfterSeconds));
    super(
      `Too many requests for ${decision.endpoint}. Retry after ${retryAfterSeconds} ` +
        `second${retryAfterSeconds === 1 ? '' : 's'}.`,
    );
    this.name = 'RateLimitError';
    this.decision = decision;
    this.endpoint = decision.endpoint;
    this.scope = scope;
    this.limitKey = decision.limitKey ?? '';
    this.limit = decision.limit;
    this.retryAfterSeconds = retryAfterSeconds;
    this.resetAt = decision.resetAt ?? new Date(0).toISOString();
    this.resetAfterSeconds = Math.max(0, Math.ceil(decision.resetAfterSeconds));
  }

  /** Client-safe JSON payload. Deliberately omits `limitKey`. */
  toJSON(): RateLimitErrorPayload {
    return {
      code: this.code,
      message: this.message,
      endpoint: this.endpoint,
      scope: this.scope,
      limit: this.limit,
      remaining: 0,
      retryAfterSeconds: this.retryAfterSeconds,
      resetAt: this.resetAt,
    };
  }
}

export interface RateLimitErrorPayload {
  code: typeof RATE_LIMITED_CODE;
  message: string;
  endpoint: RateLimitEndpoint;
  scope: RateLimitScope;
  limit: number;
  remaining: 0;
  retryAfterSeconds: number;
  resetAt: string;
}

/** Type guard for `RateLimitError`. */
export function isRateLimitError(error: unknown): error is RateLimitError {
  return error instanceof RateLimitError;
}

/** Standard rate-limit headers for a decision. */
export function buildRateLimitHeaders(decision: RateLimitDecision): Headers {
  const headers = new Headers();
  headers.set('RateLimit-Limit', String(decision.limit));
  headers.set('RateLimit-Remaining', String(Math.max(0, decision.remaining)));
  headers.set('RateLimit-Reset', String(Math.max(0, Math.ceil(decision.resetAfterSeconds))));
  if (!decision.allowed) {
    headers.set('Retry-After', String(Math.max(1, Math.ceil(decision.retryAfterSeconds))));
  }
  return headers;
}

/** Renders a typed 429 `Response` (JSON body + retry headers). */
export function rateLimitErrorResponse(
  error: RateLimitError,
  extraHeaders?: HeadersInit,
): Response {
  const headers = buildRateLimitHeaders(error.decision);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  if (extraHeaders !== undefined) {
    const extra = new Headers(extraHeaders);
    for (const [name, value] of extra) headers.set(name, value);
    // The typed rate-limit headers always describe the actual error and must
    // not be overridden by caller-supplied extras.
    for (const [name, value] of buildRateLimitHeaders(error.decision)) {
      headers.set(name, value);
    }
  }
  return new Response(JSON.stringify({ error: error.toJSON() }), {
    status: RATE_LIMITED_STATUS,
    statusText: 'Too Many Requests',
    headers,
  });
}

/** Returns a copy of `response` with rate-limit headers attached. */
export function withRateLimitHeaders(
  response: Response,
  decision: RateLimitDecision,
): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of buildRateLimitHeaders(decision)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Convenience: parse a typed 429 response body produced above. */
export async function readRateLimitErrorPayload(
  response: Response,
): Promise<RateLimitErrorPayload | null> {
  try {
    const body = (await response.json()) as { error?: RateLimitErrorPayload };
    if (body?.error?.code === RATE_LIMITED_CODE) return body.error;
    return null;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Token bucket limiter                                                       */
/* -------------------------------------------------------------------------- */

interface BucketState {
  tokens: number;
  updatedAt: number;
  capacity: number;
  refillPerSecond: number;
}

export interface RateLimiterOptions {
  /** Injectable clock returning epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /** Per-endpoint / per-scope overrides merged over the defaults. */
  policy?: RateLimitPolicyOverrides;
  /** Upper bound on retained buckets; idle/full buckets are evicted first. */
  maxBuckets?: number;
}

const EPSILON = 1e-9;
const DEFAULT_MAX_BUCKETS = 10_000;

function mergePolicy(overrides?: RateLimitPolicyOverrides): RateLimitPolicy {
  const merged: Record<string, EndpointPolicy> = {};
  for (const endpoint of RATE_LIMIT_ENDPOINTS) {
    const base = DEFAULT_RATE_LIMIT_POLICY[endpoint];
    const override = overrides?.[endpoint];
    const mergeBucket = (bucket: BucketPolicy, patch?: Partial<BucketPolicy>): BucketPolicy => {
      const capacity = patch?.capacity ?? bucket.capacity;
      const refillPerSecond = patch?.refillPerSecond ?? bucket.refillPerSecond;
      if (!Number.isFinite(capacity) || capacity < 1) {
        throw new RangeError(`Invalid capacity for ${endpoint}: ${String(capacity)}`);
      }
      if (!Number.isFinite(refillPerSecond) || refillPerSecond <= 0) {
        throw new RangeError(`Invalid refillPerSecond for ${endpoint}: ${String(refillPerSecond)}`);
      }
      return Object.freeze({ capacity, refillPerSecond });
    };
    merged[endpoint] = Object.freeze({
      client: mergeBucket(base.client, override?.client),
      account: mergeBucket(base.account, override?.account),
    });
  }
  return Object.freeze(merged) as RateLimitPolicy;
}

function assertEndpoint(endpoint: unknown): asserts endpoint is RateLimitEndpoint {
  if (
    typeof endpoint !== 'string' ||
    !(RATE_LIMIT_ENDPOINTS as readonly string[]).includes(endpoint)
  ) {
    throw new TypeError(
      `Unknown rate-limit endpoint: ${String(endpoint)}. Expected one of ${RATE_LIMIT_ENDPOINTS.join(', ')}.`,
    );
  }
}

function normalizeKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function toPositiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw new RangeError(`${label} must be a finite number >= 1.`);
  }
  if (!Number.isInteger(value) && label === 'cost') {
    throw new RangeError('cost must be an integer.');
  }
  return value;
}

/**
 * In-memory token-bucket limiter keyed by `(scope, endpoint, key)`.
 *
 * The limiter is safe to share across route handlers within one Node process.
 * State is intentionally process-local: a multi-instance deployment would
 * swap the `Map` for a shared store, but the public decision/error contract
 * stays identical.
 */
export class RateLimiter {
  private readonly now: () => number;
  private readonly policy: RateLimitPolicy;
  private readonly maxBuckets: number;
  private readonly buckets = new Map<string, BucketState>();

  constructor(options: RateLimiterOptions = {}) {
    this.now = options.now ?? Date.now;
    this.policy = mergePolicy(options.policy);
    const maxBuckets = options.maxBuckets ?? DEFAULT_MAX_BUCKETS;
    if (!Number.isFinite(maxBuckets) || maxBuckets < 1) {
      throw new RangeError('maxBuckets must be a finite number >= 1.');
    }
    this.maxBuckets = Math.floor(maxBuckets);
  }

  /** Number of buckets currently held in memory. */
  get size(): number {
    return this.buckets.size;
  }

  /** Bucket key for a scope/endpoint/key triple. */
  static bucketKey(
    scope: RateLimitScope,
    endpoint: RateLimitEndpoint,
    key: string,
  ): string {
    return `${scope}:${endpoint}:${encodeURIComponent(key)}`;
  }

  /** Current policy for an endpoint. */
  policyFor(endpoint: RateLimitEndpoint): EndpointPolicy {
    assertEndpoint(endpoint);
    return this.policy[endpoint];
  }

  /**
   * Consumes `cost` tokens from every bucket named by `keys` when all of them
   * can afford it; otherwise debits none and returns a rejected decision.
   * Never throws for an exhausted bucket (use `enforce` for that).
   */
  check(
    endpoint: RateLimitEndpoint,
    keys: RateLimitKeys,
    cost = 1,
  ): RateLimitDecision {
    assertEndpoint(endpoint);
    toPositiveInteger(cost, 'cost');
    if (!Number.isInteger(cost)) {
      throw new RangeError('cost must be an integer.');
    }

    const clientKey = normalizeKey(keys?.clientKey);
    const accountKey = normalizeKey(keys?.accountKey);
    if (clientKey === null && accountKey === null) {
      throw new TypeError('At least one of clientKey or accountKey is required.');
    }

    const now = this.now();
    if (!Number.isFinite(now)) {
      throw new RangeError('Clock must return a finite epoch-millisecond number.');
    }

    const endpointPolicy = this.policy[endpoint];
    const requested: Array<{ scope: RateLimitScope; key: string }> = [];
    if (clientKey !== null) requested.push({ scope: 'client', key: clientKey });
    if (accountKey !== null) requested.push({ scope: 'account', key: accountKey });

    for (const item of requested) {
      const bucket = item.scope === 'client' ? endpointPolicy.client : endpointPolicy.account;
      if (cost > bucket.capacity) {
        throw new RangeError(
          `cost ${cost} exceeds the ${item.scope} bucket capacity ${bucket.capacity} for ${endpoint}.`,
        );
      }
    }

    const protectedKeys = new Set(
      requested.map((item) => RateLimiter.bucketKey(item.scope, endpoint, item.key)),
    );
    this.prune(now, protectedKeys);

    interface Attempt {
      scope: RateLimitScope;
      limitKey: string;
      state: BucketState | undefined;
      capacity: number;
      refillPerSecond: number;
      tokens: number;
      allowed: boolean;
      after: number;
      retryAfterSeconds: number;
    }

    const attempts: Attempt[] = requested.map((item) => {
      const bucket = item.scope === 'client' ? endpointPolicy.client : endpointPolicy.account;
      const limitKey = RateLimiter.bucketKey(item.scope, endpoint, item.key);
      const state = this.buckets.get(limitKey);
      let tokens = bucket.capacity;
      if (state !== undefined) {
        const elapsedMs = Math.max(0, now - state.updatedAt);
        tokens = Math.min(
          bucket.capacity,
          state.tokens + (elapsedMs / 1000) * bucket.refillPerSecond,
        );
      }
      const allowed = tokens + EPSILON >= cost;
      const after = allowed ? Math.max(0, tokens - cost) : tokens;
      const deficit = cost - tokens;
      const retryAfterSeconds = allowed
        ? 0
        : Math.max(1, Math.ceil(deficit / bucket.refillPerSecond - EPSILON));
      return {
        scope: item.scope,
        limitKey,
        state,
        capacity: bucket.capacity,
        refillPerSecond: bucket.refillPerSecond,
        tokens,
        allowed,
        after,
        retryAfterSeconds,
      };
    });

    const allowed = attempts.every((attempt) => attempt.allowed);

    // Commit: on success debit every bucket; on rejection only record the
    // refill (no bucket is debited for a request that was refused).
    for (const attempt of attempts) {
      if (allowed || attempt.state !== undefined) {
        this.buckets.set(attempt.limitKey, {
          // On a rejected request every bucket keeps its refilled (undebited)
          // balance, even buckets that individually had enough tokens.
          tokens: allowed ? attempt.after : attempt.tokens,
          updatedAt: now,
          capacity: attempt.capacity,
          refillPerSecond: attempt.refillPerSecond,
        });
      }
    }

    if (!allowed) {
      const failing =
        attempts.find((attempt) => !attempt.allowed) ?? attempts[attempts.length - 1]!;
      const retryAfterSeconds = Math.max(1, failing.retryAfterSeconds);
      return Object.freeze({
        allowed: false,
        endpoint,
        scope: failing.scope,
        limitKey: failing.limitKey,
        limit: failing.capacity,
        remaining: 0,
        retryAfterSeconds,
        resetAfterSeconds: retryAfterSeconds,
        resetAt: new Date(now + retryAfterSeconds * 1000).toISOString(),
        cost,
      });
    }

    // Report the bucket closest to exhaustion.
    let tightest = attempts[0]!;
    for (const attempt of attempts) {
      if (attempt.after < tightest.after) tightest = attempt;
    }
    const resetAfterSeconds = Math.max(
      0,
      Math.ceil((tightest.capacity - tightest.after) / tightest.refillPerSecond - EPSILON),
    );
    return Object.freeze({
      allowed: true,
      endpoint,
      scope: tightest.scope,
      limitKey: tightest.limitKey,
      limit: tightest.capacity,
      remaining: Math.max(0, Math.floor(tightest.after + EPSILON)),
      retryAfterSeconds: 0,
      resetAfterSeconds,
      resetAt: new Date(now + resetAfterSeconds * 1000).toISOString(),
      cost,
    });
  }

  /**
   * Like `check`, but throws a typed `RateLimitError` (429, Retry-After) when
   * the request is rejected.
   */
  enforce(
    endpoint: RateLimitEndpoint,
    keys: RateLimitKeys,
    cost = 1,
  ): RateLimitDecision {
    const decision = this.check(endpoint, keys, cost);
    if (!decision.allowed) throw new RateLimitError(decision);
    return decision;
  }

  /** Remaining whole tokens in one bucket, refilled at the current time. */
  remaining(
    endpoint: RateLimitEndpoint,
    scope: RateLimitScope,
    key: string,
  ): number {
    assertEndpoint(endpoint);
    if (scope !== 'client' && scope !== 'account') {
      throw new TypeError(`Unknown rate-limit scope: ${String(scope)}`);
    }
    const normalized = normalizeKey(key);
    if (normalized === null) return 0;
    const limitKey = RateLimiter.bucketKey(scope, endpoint, normalized);
    const state = this.buckets.get(limitKey);
    if (state === undefined) {
      const bucket = this.policy[endpoint][scope];
      return Math.floor(bucket.capacity);
    }
    const elapsedMs = Math.max(0, this.now() - state.updatedAt);
    const tokens = Math.min(
      state.capacity,
      state.tokens + (elapsedMs / 1000) * state.refillPerSecond,
    );
    return Math.floor(tokens + EPSILON);
  }

  /** Drops every bucket (used by tests and administrative resets). */
  clear(): void {
    this.buckets.clear();
  }

  /**
   * Bounded-memory housekeeping: when the table is full, drop fully-refilled
   * buckets first, then the least-recently-used buckets, never touching the
   * buckets named by the current request.
   */
  private prune(now: number, protectedKeys: ReadonlySet<string>): void {
    if (this.buckets.size < this.maxBuckets) return;

    for (const [key, state] of this.buckets) {
      if (this.buckets.size < this.maxBuckets) break;
      if (protectedKeys.has(key)) continue;
      const elapsedMs = Math.max(0, now - state.updatedAt);
      const tokens = state.tokens + (elapsedMs / 1000) * state.refillPerSecond;
      if (tokens + EPSILON >= state.capacity) this.buckets.delete(key);
    }

    if (this.buckets.size < this.maxBuckets) return;

    const evictable = [...this.buckets.entries()]
      .filter(([key]) => !protectedKeys.has(key))
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [key] of evictable) {
      if (this.buckets.size < this.maxBuckets) break;
      this.buckets.delete(key);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Route-handler helper                                                       */
/* -------------------------------------------------------------------------- */

/** Derives a client key from proxy-aware request headers. */
export function deriveClientKey(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded !== null) {
    const first = forwarded.split(',')[0]?.trim();
    if (first !== undefined && first !== '') return first;
  }
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp !== undefined && realIp !== '') return realIp;
  return 'anonymous';
}

/**
 * Wraps a handler with the limiter: rejected requests return the typed 429
 * response, allowed responses gain `RateLimit-*` headers.
 */
export async function withRateLimit(
  limiter: RateLimiter,
  endpoint: RateLimitEndpoint,
  keys: RateLimitKeys,
  handler: (decision: RateLimitDecision) => Response | Promise<Response>,
): Promise<Response> {
  let decision: RateLimitDecision;
  try {
    decision = limiter.enforce(endpoint, keys);
  } catch (error) {
    if (isRateLimitError(error)) return rateLimitErrorResponse(error);
    throw error;
  }
  const response = await handler(decision);
  return withRateLimitHeaders(response, decision);
}
