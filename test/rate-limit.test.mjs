import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_RATE_LIMIT_POLICY,
  RATE_LIMIT_ENDPOINTS,
  RATE_LIMITED_CODE,
  RateLimitError,
  RateLimiter,
  bucketPolicy,
  buildRateLimitHeaders,
  deriveClientKey,
  isRateLimitError,
  rateLimitErrorResponse,
  readRateLimitErrorPayload,
  withRateLimit,
  withRateLimitHeaders,
} from '../src/server/domain/security/rate-limit.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function makeLimiter({ start = '2026-12-29T10:00:00.000Z', ...options } = {}) {
  let current = Date.parse(start);
  const limiter = new RateLimiter({ now: () => current, ...options });
  return {
    limiter,
    nowMs: () => current,
    advance(ms) {
      current += ms;
    },
    set(iso) {
      current = Date.parse(iso);
    },
  };
}

function expectRateLimitError(fn, expected = {}) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof RateLimitError, `expected RateLimitError, got ${caught}`);
  assert.equal(caught.name, 'RateLimitError');
  assert.equal(caught.code, RATE_LIMITED_CODE);
  assert.equal(caught.status, 429);
  assert.equal(isRateLimitError(caught), true);
  assert.equal(typeof caught.retryAfterSeconds, 'number');
  assert.ok(caught.retryAfterSeconds >= 1, 'retryAfterSeconds must be >= 1');
  assert.ok(Number.isInteger(caught.retryAfterSeconds));
  for (const [field, value] of Object.entries(expected)) {
    assert.equal(caught[field], value, `error.${field}`);
  }
  return caught;
}

/* -------------------------------------------------------------------------- */
/* Policy and configuration                                                   */
/* -------------------------------------------------------------------------- */

test('default policy covers login, registration, submission, comment and ai endpoints', () => {
  assert.deepEqual(
    [...RATE_LIMIT_ENDPOINTS],
    ['login', 'registration', 'submission', 'comment', 'ai'],
  );
  for (const endpoint of RATE_LIMIT_ENDPOINTS) {
    const policy = DEFAULT_RATE_LIMIT_POLICY[endpoint];
    assert.ok(policy, `policy for ${endpoint}`);
    for (const scope of ['client', 'account']) {
      assert.ok(policy[scope].capacity >= 1);
      assert.ok(policy[scope].refillPerSecond > 0);
    }
    // Burst should refill fully within a reasonable bound.
    assert.ok(
      policy.client.capacity / policy.client.refillPerSecond <= 3600,
      `${endpoint} client window too long`,
    );
  }
  assert.equal(Object.isFrozen(DEFAULT_RATE_LIMIT_POLICY.login), true);
  assert.equal(Object.isFrozen(DEFAULT_RATE_LIMIT_POLICY.login.client), true);
});

test('bucketPolicy derives a refill rate from a window and rejects invalid values', () => {
  const policy = bucketPolicy(10, 60);
  assert.equal(policy.capacity, 10);
  assert.ok(Math.abs(policy.refillPerSecond - 10 / 60) < 1e-12);
  assert.throws(() => bucketPolicy(0, 60), RangeError);
  assert.throws(() => bucketPolicy(10, 0), RangeError);
  assert.throws(() => bucketPolicy(Number.NaN, 60), RangeError);
});

/* -------------------------------------------------------------------------- */
/* Rejection, typed error and retry-after                                     */
/* -------------------------------------------------------------------------- */

test('requests beyond the bucket limit are rejected with a typed 429 and retry-after value', () => {
  const { limiter } = makeLimiter({
    policy: {
      login: {
        client: { capacity: 100, refillPerSecond: 1 },
        account: { capacity: 3, refillPerSecond: 0.25 },
      },
    },
  });

  for (let i = 0; i < 3; i += 1) {
    const decision = limiter.check('login', { clientKey: 'client-1', accountKey: 'acct-1' });
    assert.equal(decision.allowed, true);
    assert.equal(decision.retryAfterSeconds, 0);
    assert.equal(decision.remaining, 2 - i);
  }

  const rejected = limiter.check('login', { clientKey: 'client-1', accountKey: 'acct-1' });
  assert.equal(rejected.allowed, false);
  assert.equal(rejected.scope, 'account');
  assert.equal(rejected.limit, 3);
  assert.equal(rejected.remaining, 0);
  assert.equal(rejected.retryAfterSeconds, 4); // 1 token deficit / 0.25 tokens per second
  assert.equal(rejected.resetAt, '2026-12-29T10:00:04.000Z');

  const error = expectRateLimitError(
    () => limiter.enforce('login', { clientKey: 'client-1', accountKey: 'acct-1' }),
    {
      endpoint: 'login',
      scope: 'account',
      limit: 3,
      remaining: 0,
      retryAfterSeconds: 4,
      resetAt: '2026-12-29T10:00:04.000Z',
    },
  );
  assert.match(error.message, /Retry after 4 seconds/);

  // A successful request still returns an allowed decision from enforce().
  const { limiter: fresh } = makeLimiter();
  const allowed = fresh.enforce('login', { clientKey: 'c', accountKey: 'a' });
  assert.equal(allowed.allowed, true);
});

test('retry-after shrinks as the bucket refills and the request succeeds at the boundary', () => {
  const { limiter, advance } = makeLimiter({
    policy: {
      login: {
        client: { capacity: 100, refillPerSecond: 1 },
        account: { capacity: 2, refillPerSecond: 0.4 }, // full in 5 s
      },
    },
  });
  const keys = { accountKey: 'acct' };
  assert.equal(limiter.check('login', keys).allowed, true);
  assert.equal(limiter.check('login', keys).allowed, true);

  // Empty bucket: one token takes ceil(1 / 0.4) = 3 seconds.
  const first = expectRateLimitError(() => limiter.enforce('login', keys), {
    retryAfterSeconds: 3,
  });
  assert.equal(first.resetAt, '2026-12-29T10:00:03.000Z');

  // After 2.4 s only 0.96 tokens exist: still rejected, short retry-after.
  advance(2400);
  expectRateLimitError(() => limiter.enforce('login', keys), { retryAfterSeconds: 1 });

  // After a further 0.1 s exactly one token exists: allowed.
  advance(100);
  const boundary = limiter.check('login', keys);
  assert.equal(boundary.allowed, true);
  assert.equal(boundary.remaining, 0);

  // And immediately empty again.
  expectRateLimitError(() => limiter.enforce('login', keys), { retryAfterSeconds: 3 });
});

test('a rejected request does not debit the other bucket', () => {
  const { limiter, advance } = makeLimiter({
    policy: {
      login: {
        client: { capacity: 5, refillPerSecond: 0.2 },
        account: { capacity: 2, refillPerSecond: 0.5 },
      },
    },
  });
  const keys = { clientKey: 'client', accountKey: 'acct' };
  assert.equal(limiter.check('login', keys).allowed, true);
  assert.equal(limiter.check('login', keys).allowed, true);
  assert.equal(limiter.remaining('login', 'client', 'client'), 3);

  // Account bucket is empty; the request is rejected but the client bucket
  // must keep its 3 remaining tokens.
  const rejected = limiter.check('login', keys);
  assert.equal(rejected.allowed, false);
  assert.equal(rejected.scope, 'account');
  assert.equal(limiter.remaining('login', 'client', 'client'), 3);
  assert.equal(limiter.remaining('login', 'account', 'acct'), 0);

  // 1 s later the account has 0.5 tokens: still rejected, client untouched
  // except for the natural refill (3 + 0.2).
  advance(1000);
  assert.equal(limiter.check('login', keys).allowed, false);
  assert.equal(limiter.remaining('login', 'client', 'client'), 3);

  // 1 s later account has 1 token: allowed, client is debited by one.
  advance(1000);
  const ok = limiter.check('login', keys);
  assert.equal(ok.allowed, true);
  assert.equal(limiter.remaining('login', 'account', 'acct'), 0);
  assert.equal(limiter.remaining('login', 'client', 'client'), 2);
});

/* -------------------------------------------------------------------------- */
/* Isolation                                                                  */
/* -------------------------------------------------------------------------- */

test('client buckets are isolated per client key and per endpoint', () => {
  const { limiter } = makeLimiter({
    policy: {
      login: {
        client: { capacity: 3, refillPerSecond: 0.05 },
        account: { capacity: 100, refillPerSecond: 1 },
      },
    },
  });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(
      limiter.check('login', { clientKey: 'client-A', accountKey: 'acct-A' }).allowed,
      true,
    );
  }
  const blocked = limiter.check('login', { clientKey: 'client-A', accountKey: 'acct-A' });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.scope, 'client');
  assert.equal(blocked.limit, 3);

  // Another client is unaffected.
  const otherClient = limiter.check('login', { clientKey: 'client-B', accountKey: 'acct-A' });
  assert.equal(otherClient.allowed, true);
  assert.equal(otherClient.remaining, 2);

  // The exhausted client stays blocked even when presenting another account.
  const sameClientOtherAccount = limiter.check('login', {
    clientKey: 'client-A',
    accountKey: 'acct-B',
  });
  assert.equal(sameClientOtherAccount.allowed, false);
  assert.equal(sameClientOtherAccount.scope, 'client');

  // Another endpoint for the same client has its own bucket.
  assert.equal(
    limiter.check('comment', { clientKey: 'client-A', accountKey: 'acct-A' }).allowed,
    true,
  );

  // The account bucket is debited only by the four allowed login requests
  // (three from client-A and one from client-B); rejected requests never
  // touch it and the comment endpoint has its own account bucket.
  assert.equal(limiter.remaining('login', 'account', 'acct-A'), 100 - 4);
});

test('account buckets are isolated per account key and per endpoint', () => {
  const { limiter } = makeLimiter({
    policy: {
      login: {
        client: { capacity: 100, refillPerSecond: 1 },
        account: { capacity: 2, refillPerSecond: 0.5 },
      },
    },
  });
  assert.equal(
    limiter.check('login', { clientKey: 'client-1', accountKey: 'acct-A' }).allowed,
    true,
  );
  assert.equal(
    limiter.check('login', { clientKey: 'client-2', accountKey: 'acct-A' }).allowed,
    true,
  );

  // A fresh client presenting the exhausted account is rejected on account scope.
  const blocked = limiter.check('login', { clientKey: 'client-3', accountKey: 'acct-A' });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.scope, 'account');
  assert.equal(blocked.limit, 2);
  assert.equal(blocked.retryAfterSeconds, 2);

  // A different account from the same fresh client is allowed.
  const otherAccount = limiter.check('login', { clientKey: 'client-3', accountKey: 'acct-B' });
  assert.equal(otherAccount.allowed, true);

  // And the same exhausted account on another endpoint is allowed.
  const otherEndpoint = limiter.check('comment', {
    clientKey: 'client-3',
    accountKey: 'acct-A',
  });
  assert.equal(otherEndpoint.allowed, true);
});

test('client-only and account-only requests work, and missing keys are rejected', () => {
  const { limiter } = makeLimiter();
  assert.equal(limiter.check('registration', { clientKey: 'c1' }).allowed, true);
  assert.equal(limiter.check('registration', { accountKey: 'a1' }).allowed, true);
  assert.equal(limiter.check('registration', { clientKey: 'c1', accountKey: null }).allowed, true);
  assert.throws(() => limiter.check('registration', {}), TypeError);
  assert.throws(() => limiter.check('registration', { clientKey: '   ' }), TypeError);
  assert.throws(() => limiter.check('registration', { clientKey: '' }), TypeError);
  assert.throws(() => limiter.check('unknown-endpoint', { clientKey: 'c1' }), TypeError);
});

test('bucket keys are namespaced so a colon in a key cannot collide with another bucket', () => {
  const { limiter } = makeLimiter({
    policy: {
      comment: {
        client: { capacity: 1, refillPerSecond: 0.001 },
        account: { capacity: 100, refillPerSecond: 1 },
      },
    },
  });
  // "client-x:comment" as an account key must not share a bucket with the
  // client bucket for "x".
  assert.equal(limiter.check('comment', { clientKey: 'x' }).allowed, true);
  assert.equal(
    limiter.check('comment', { clientKey: 'fresh', accountKey: 'x:comment' }).allowed,
    true,
  );
  assert.equal(
    RateLimiter.bucketKey('client', 'comment', 'x'),
    'client:comment:x',
  );
  assert.equal(
    RateLimiter.bucketKey('client', 'comment', 'a:b'),
    'client:comment:a%3Ab',
  );
});

/* -------------------------------------------------------------------------- */
/* Refill over simulated time                                                 */
/* -------------------------------------------------------------------------- */

test('buckets refill over simulated time using the injected clock and cap at capacity', () => {
  const { limiter, advance } = makeLimiter({
    policy: {
      login: {
        client: { capacity: 3, refillPerSecond: 0.1 }, // 10 s per token
        account: { capacity: 100, refillPerSecond: 1 },
      },
    },
  });
  const keys = { clientKey: 'client' };
  for (let i = 0; i < 3; i += 1) assert.equal(limiter.check('login', keys).allowed, true);
  expectRateLimitError(() => limiter.enforce('login', keys), { retryAfterSeconds: 10 });

  // Halfway to one token: still rejected, retry-after halved.
  advance(5000);
  expectRateLimitError(() => limiter.enforce('login', keys), { retryAfterSeconds: 5 });

  // Exactly one token has accrued: one request allowed, the next rejected.
  advance(5000);
  assert.equal(limiter.check('login', keys).allowed, true);
  expectRateLimitError(() => limiter.enforce('login', keys), { retryAfterSeconds: 10 });

  // A very long idle period refills to capacity but never beyond it.
  advance(24 * 60 * 60 * 1000);
  assert.equal(limiter.remaining('login', 'client', 'client'), 3);
  for (let i = 0; i < 3; i += 1) assert.equal(limiter.check('login', keys).allowed, true);
  expectRateLimitError(() => limiter.enforce('login', keys), { retryAfterSeconds: 10 });
});

test('fractional refill is tracked without drift and each endpoint uses its own policy', () => {
  let current = 0;
  const limiter = new RateLimiter({ now: () => current });
  // default comment policy: client 20/min, account 10/min
  assert.equal(limiter.policyFor('comment').client.capacity, 20);
  assert.equal(limiter.policyFor('comment').account.capacity, 10);
  // default ai policy: client 10/min, account 5/10min
  assert.equal(limiter.policyFor('ai').account.capacity, 5);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(limiter.check('ai', { accountKey: 'acct' }).allowed, true);
  }
  const blocked = limiter.check('ai', { accountKey: 'acct' });
  assert.equal(blocked.allowed, false);
  // 5 tokens / 600 s = 1 token per 120 s
  assert.equal(blocked.retryAfterSeconds, 120);
  current += 119_000;
  expectRateLimitError(() => limiter.enforce('ai', { accountKey: 'acct' }), {
    retryAfterSeconds: 1,
  });
  current += 1000;
  assert.equal(limiter.check('ai', { accountKey: 'acct' }).allowed, true);
});

test('cost consumes multiple tokens and invalid costs are refused', () => {
  const { limiter } = makeLimiter();
  const decision = limiter.check('comment', { clientKey: 'c', accountKey: 'a' }, 5);
  assert.equal(decision.allowed, true);
  assert.equal(decision.cost, 5);
  assert.equal(decision.remaining, 5); // account bucket 10 - 5 is the tightest

  assert.throws(() => limiter.check('comment', { clientKey: 'c' }, 0), RangeError);
  assert.throws(() => limiter.check('comment', { clientKey: 'c' }, -1), RangeError);
  assert.throws(() => limiter.check('comment', { clientKey: 'c' }, 1.5), RangeError);
  assert.throws(() => limiter.check('comment', { clientKey: 'c' }, 10_000), RangeError);
});

/* -------------------------------------------------------------------------- */
/* Typed HTTP 429 response                                                    */
/* -------------------------------------------------------------------------- */

test('rateLimitErrorResponse renders a typed JSON 429 with Retry-After headers', async () => {
  const { limiter } = makeLimiter({
    policy: {
      login: {
        client: { capacity: 1, refillPerSecond: 0.5 },
        account: { capacity: 100, refillPerSecond: 1 },
      },
    },
  });
  assert.equal(limiter.check('login', { clientKey: '203.0.113.7' }).allowed, true);
  const error = expectRateLimitError(
    () => limiter.enforce('login', { clientKey: '203.0.113.7', accountKey: 'acct-9' }),
    { retryAfterSeconds: 2 },
  );

  const response = rateLimitErrorResponse(error);
  assert.equal(response.status, 429);
  assert.equal(response.statusText, 'Too Many Requests');
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal(response.headers.get('retry-after'), '2');
  assert.equal(response.headers.get('ratelimit-limit'), '1');
  assert.equal(response.headers.get('ratelimit-remaining'), '0');
  assert.equal(response.headers.get('ratelimit-reset'), '2');
  assert.equal(response.headers.get('cache-control'), 'no-store');

  const raw = await response.clone().json();
  assert.equal(raw.error.code, 'RATE_LIMITED');
  assert.equal(raw.error.status, undefined); // payload is client-safe and compact
  assert.equal(raw.error.endpoint, 'login');
  assert.equal(raw.error.scope, 'client');
  assert.equal(raw.error.retryAfterSeconds, 2);
  assert.equal(raw.error.limit, 1);
  assert.equal(raw.error.resetAt, '2026-12-29T10:00:02.000Z');
  assert.equal('limitKey' in raw.error, false);
  assert.equal(JSON.stringify(raw).includes('203.0.113.7'), false);

  const payload = await readRateLimitErrorPayload(response);
  assert.deepEqual(payload, raw.error);

  // Extra headers are merged without overriding the typed rate-limit headers.
  const withExtra = rateLimitErrorResponse(error, { 'X-Request-Id': 'req-1', 'Retry-After': '99' });
  assert.equal(withExtra.headers.get('x-request-id'), 'req-1');
  assert.equal(withExtra.headers.get('retry-after'), '2');
});

test('readRateLimitErrorPayload ignores non-rate-limit responses', async () => {
  assert.equal(await readRateLimitErrorPayload(Response.json({ error: 'nope' }, { status: 429 })), null);
  assert.equal(await readRateLimitErrorPayload(new Response('not json', { status: 500 })), null);
  assert.equal(await readRateLimitErrorPayload(Response.json({ ok: true })), null);
});

test('withRateLimit returns 429 without calling the handler, and annotates allowed responses', async () => {
  const { limiter } = makeLimiter({
    policy: {
      comment: {
        client: { capacity: 1, refillPerSecond: 0.1 },
        account: { capacity: 100, refillPerSecond: 1 },
      },
    },
  });

  let calls = 0;
  const handler = async () => {
    calls += 1;
    return Response.json({ commentId: 'c1' }, { status: 201 });
  };

  const first = await withRateLimit(limiter, 'comment', { clientKey: 'c1' }, handler);
  assert.equal(first.status, 201);
  assert.equal(calls, 1);
  assert.equal(first.headers.get('ratelimit-remaining'), '0');
  assert.equal(first.headers.get('ratelimit-limit'), '1');
  assert.equal(first.headers.get('retry-after'), null);
  assert.deepEqual(await first.json(), { commentId: 'c1' });

  const second = await withRateLimit(limiter, 'comment', { clientKey: 'c1' }, handler);
  assert.equal(second.status, 429);
  assert.equal(calls, 1, 'handler must not run for a rate-limited request');
  assert.equal(second.headers.get('retry-after'), '10');
  const body = await second.json();
  assert.equal(body.error.code, 'RATE_LIMITED');
  assert.equal(body.error.endpoint, 'comment');
  assert.equal(body.error.retryAfterSeconds, 10);
});

test('withRateLimitHeaders preserves status and body while adding headers', async () => {
  const { limiter } = makeLimiter();
  const decision = limiter.check('submission', { clientKey: 'c', accountKey: 'a' });
  const response = withRateLimitHeaders(new Response('plain', { status: 202 }), decision);
  assert.equal(response.status, 202);
  assert.equal(await response.text(), 'plain');
  const headers = buildRateLimitHeaders(decision);
  assert.equal(headers.get('ratelimit-limit'), String(decision.limit));
  assert.equal(headers.get('retry-after'), null);
});

/* -------------------------------------------------------------------------- */
/* Memory bounds and helper utilities                                         */
/* -------------------------------------------------------------------------- */

test('bucket storage stays bounded under many distinct client keys', () => {
  const { limiter, advance } = makeLimiter({
    maxBuckets: 3,
    policy: {
      comment: {
        client: { capacity: 1, refillPerSecond: 1 },
        account: { capacity: 100, refillPerSecond: 1 },
      },
    },
  });
  for (let i = 0; i < 25; i += 1) {
    limiter.check('comment', { clientKey: `client-${i}` });
    assert.ok(limiter.size <= 3, `size ${limiter.size} should stay <= 3`);
  }
  // The most recent bucket survived eviction.
  assert.equal(limiter.check('comment', { clientKey: 'client-24' }).allowed, false);
  // After refill, idle buckets are dropped and new keys are still served.
  advance(5000);
  assert.equal(limiter.check('comment', { clientKey: 'client-new' }).allowed, true);
  assert.ok(limiter.size <= 3);
});

test('clear resets every bucket and remaining() reports refilled tokens', () => {
  const { limiter, advance } = makeLimiter({
    policy: {
      submission: {
        client: { capacity: 2, refillPerSecond: 0.5 },
        account: { capacity: 2, refillPerSecond: 0.25 },
      },
    },
  });
  limiter.check('submission', { clientKey: 'c', accountKey: 'a' });
  assert.equal(limiter.remaining('submission', 'client', 'c'), 1);
  assert.equal(limiter.remaining('submission', 'account', 'a'), 1);
  advance(2000);
  assert.equal(limiter.remaining('submission', 'client', 'c'), 2);
  assert.equal(limiter.remaining('submission', 'account', 'a'), 1); // 1 + 0.5
  assert.equal(limiter.remaining('submission', 'client', ''), 0);
  assert.ok(limiter.size > 0);
  limiter.clear();
  assert.equal(limiter.size, 0);
  assert.equal(limiter.remaining('submission', 'client', 'c'), 2);
});

test('deriveClientKey prefers the left-most forwarded address and falls back cleanly', () => {
  const forwarded = new Request('http://localhost/api/login', {
    headers: { 'x-forwarded-for': ' 198.51.100.4, 10.0.0.1', 'x-real-ip': '10.0.0.9' },
  });
  assert.equal(deriveClientKey(forwarded), '198.51.100.4');

  const realIp = new Request('http://localhost/api/login', {
    headers: { 'x-real-ip': ' 203.0.113.5 ' },
  });
  assert.equal(deriveClientKey(realIp), '203.0.113.5');

  const none = new Request('http://localhost/api/login');
  assert.equal(deriveClientKey(none), 'anonymous');
});
