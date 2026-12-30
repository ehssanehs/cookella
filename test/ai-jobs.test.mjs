import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { runMigrations } from '../src/lib/db/migrator.ts';
import {
  AiJobsError,
  AiJobsService,
  DEFAULT_MAX_ATTEMPTS,
  MAX_ATTEMPTS_LIMIT,
  canonicalJson,
  computeInputHash,
  createAiJobsService,
  estimateCostMicros,
  isAiJobsError,
} from '../src/server/domain/ai/jobs.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const INPUT = { prompt: 'Suggest a Persian dinner', servings: 4 };

function makeHarness(options = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db);

  let current = new Date('2026-12-30T10:00:00.000Z');
  const clock = {
    now: () => new Date(current.getTime()),
    advance(ms) {
      current = new Date(current.getTime() + ms);
    },
    set(iso) {
      current = new Date(iso);
    },
  };

  const service = new AiJobsService(db, {
    now: clock.now,
    ...options,
  });

  return { db, service, clock };
}

function countRows(db, table, where = '', params = []) {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`)
    .get(...params);
  return Number(row.n);
}

function successProvider(output, options = {}) {
  let calls = 0;
  return {
    name: options.name ?? 'local',
    model: options.model ?? 'local-deterministic',
    get calls() {
      return calls;
    },
    async generate(request) {
      calls += 1;
      options.onCall?.(request, calls);
      return {
        ok: true,
        output,
        outputRef: options.outputRef,
        usage: options.usage,
      };
    },
  };
}

function failingProvider(reason, options = {}) {
  let calls = 0;
  return {
    name: 'local',
    model: 'local-deterministic',
    get calls() {
      return calls;
    },
    async generate(request) {
      calls += 1;
      options.onCall?.(request, calls);
      if (options.throwError) {
        throw new Error(reason);
      }
      return {
        ok: false,
        error: reason,
        partialOutput: options.partialOutput,
        usage: options.usage,
      };
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Successful invocation                                                      */
/* -------------------------------------------------------------------------- */

test('successful invocation writes exactly one job with hash, output ref, duration and cost', async (t) => {
  const { db, service, clock } = makeHarness();
  t.after(() => db.close());

  const provider = successProvider(
    { recipeId: 'stew-1', title: 'Herb Stew' },
    {
      onCall: () => clock.advance(250),
      usage: { tokensIn: 40, tokensOut: 60 },
    },
  );

  const result = await service.invoke(provider, {
    feature: 'recipe_generation',
    input: INPUT,
    userId: null,
    locale: 'en',
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'success');
  assert.equal(result.output.title, 'Herb Stew');

  // One job row, no attempt leftovers beyond that job.
  assert.equal(countRows(db, 'ai_jobs'), 1);
  assert.equal(countRows(db, 'ai_job_attempts'), 1);

  const job = result.job;
  assert.equal(job.id, 1);
  assert.equal(job.feature, 'recipe_generation');
  assert.equal(job.status, 'success');
  assert.equal(job.inputHash, computeInputHash(INPUT));
  assert.equal(job.inputHash.length, 64);
  assert.match(job.inputHash, /^[0-9a-f]{64}$/);
  assert.equal(job.outputRef, `ai_recipe_generation_${job.outputRef.split('_').pop()}`);
  assert.ok(job.outputRef.length > 0);
  assert.equal(job.durationMs, 250);
  assert.ok(job.durationMs > 0);
  assert.equal(job.tokensIn, 40);
  assert.equal(job.tokensOut, 60);
  // 40 * 2 + 60 * 6 = 440 micros
  assert.equal(job.estimatedCostMicros, 440);
  assert.equal(job.attempts, 1);
  assert.equal(job.maxAttempts, DEFAULT_MAX_ATTEMPTS);
  assert.deepEqual(job.output, { recipeId: 'stew-1', title: 'Herb Stew' });
  assert.equal(job.failureReason, null);
  assert.deepEqual(job.failureReasons, []);
  assert.equal(job.startedAt, '2026-12-30T10:00:00.000Z');
  assert.equal(job.completedAt, '2026-12-30T10:00:00.250Z');

  // Storage columns reflect the domain record; DB status uses the schema value.
  const row = db.prepare('SELECT * FROM ai_jobs WHERE id = 1').get();
  assert.equal(row.status, 'succeeded');
  assert.equal(row.input_hash, job.inputHash);
  assert.equal(row.output_ref, job.outputRef);
  assert.equal(row.duration_ms, 250);
  assert.equal(row.cost_micros, 440);
  assert.equal(row.error_message, null);
  assert.equal(row.attempts, 1);

  // Result mirrors the job metrics.
  assert.equal(result.outputRef, job.outputRef);
  assert.equal(result.durationMs, 250);
  assert.equal(result.estimatedCostMicros, 440);
});

test('provider-supplied output reference is preserved and custom usage cost is honoured', async (t) => {
  const { db, service, clock } = makeHarness();
  t.after(() => db.close());

  const provider = successProvider(
    { answer: 'ok' },
    {
      outputRef: 'artifact://assistant/42',
      usage: { tokensIn: 10, tokensOut: 20, costMicros: 1234 },
      onCall: () => clock.advance(5),
    },
  );

  const result = await service.invoke(provider, {
    feature: 'assistant',
    input: { question: 'What can I cook with lentils?' },
  });

  assert.equal(result.ok, true);
  assert.equal(result.outputRef, 'artifact://assistant/42');
  assert.equal(result.job.outputRef, 'artifact://assistant/42');
  assert.equal(result.job.estimatedCostMicros, 1234);
});

test('when the provider reports no usage a deterministic token and cost estimate is stored', async (t) => {
  const { db, service, clock } = makeHarness();
  t.after(() => db.close());

  const provider = successProvider({ ok: 'yes' }, { onCall: () => clock.advance(5) });
  const result = await service.invoke(provider, {
    feature: 'assistant',
    input: { q: 'hello' },
  });

  assert.equal(result.ok, true);
  assert.ok(result.job.tokensIn > 0);
  assert.ok(result.job.tokensOut > 0);
  assert.equal(
    result.job.estimatedCostMicros,
    estimateCostMicros(result.job.tokensIn, result.job.tokensOut),
  );
  assert.ok(result.job.estimatedCostMicros > 0);
});

/* -------------------------------------------------------------------------- */
/* Retries and failure recording                                              */
/* -------------------------------------------------------------------------- */

test('a failing provider is retried a bounded number of times and recorded with failure reason', async (t) => {
  const { db, service, clock } = makeHarness();
  t.after(() => db.close());

  const provider = failingProvider('upstream exploded', {
    onCall: () => clock.advance(100),
  });

  const result = await service.invoke(provider, {
    feature: 'assistant',
    input: INPUT,
    maxAttempts: 4,
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(provider.calls, 4);
  assert.equal(result.attempts, 4);
  assert.equal(result.failureReason, 'upstream exploded');
  assert.deepEqual(result.failureReasons, [
    'upstream exploded',
    'upstream exploded',
    'upstream exploded',
    'upstream exploded',
  ]);

  // Exactly one failed job row with the bounded attempts and reason.
  assert.equal(countRows(db, 'ai_jobs'), 1);
  const job = result.job;
  assert.equal(job.status, 'failed');
  assert.equal(job.attempts, 4);
  assert.equal(job.maxAttempts, 4);
  assert.equal(job.failureReason, 'upstream exploded');
  assert.equal(job.outputRef, null);
  assert.equal(job.output, null);
  assert.equal(job.durationMs, 400);
  assert.equal(job.completedAt, '2026-12-30T10:00:00.400Z');

  const row = db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(job.id);
  assert.equal(row.status, 'failed');
  assert.equal(row.error_message, 'upstream exploded');
  assert.equal(row.attempts, 4);
  assert.equal(row.output, null);

  // Every attempt is recorded with its reason.
  const attempts = service.listAttempts(job.id);
  assert.equal(attempts.length, 4);
  assert.deepEqual(
    attempts.map((attempt) => attempt.attempt),
    [1, 2, 3, 4],
  );
  for (const attempt of attempts) {
    assert.equal(attempt.status, 'failed');
    assert.equal(attempt.errorMessage, 'upstream exploded');
    assert.equal(attempt.durationMs, 100);
  }
});

test('thrown provider errors are retried and recorded with the error message', async (t) => {
  const { db, service } = makeHarness();
  t.after(() => db.close());

  const provider = failingProvider('network unavailable', { throwError: true });
  const result = await service.invoke(provider, {
    feature: 'substitution',
    input: { ingredient: 'butter' },
    maxAttempts: 2,
  });

  assert.equal(result.ok, false);
  assert.equal(provider.calls, 2);
  assert.equal(result.job.attempts, 2);
  assert.equal(result.job.failureReason, 'network unavailable');
  assert.equal(result.failureReason, 'network unavailable');
});

test('default retry bound is three and caller requests are clamped to the hard limit', async (t) => {
  const { db, service } = makeHarness();
  t.after(() => db.close());

  const defaultProvider = failingProvider('boom');
  const defaultResult = await service.invoke(defaultProvider, {
    feature: 'assistant',
    input: INPUT,
  });
  assert.equal(defaultProvider.calls, DEFAULT_MAX_ATTEMPTS);
  assert.equal(defaultResult.job.attempts, DEFAULT_MAX_ATTEMPTS);

  const excessiveProvider = failingProvider('still boom');
  const excessiveResult = await service.invoke(excessiveProvider, {
    feature: 'assistant',
    input: INPUT,
    maxAttempts: 1000,
  });
  assert.equal(excessiveProvider.calls, MAX_ATTEMPTS_LIMIT);
  assert.equal(excessiveResult.job.maxAttempts, MAX_ATTEMPTS_LIMIT);
  assert.equal(excessiveResult.job.attempts, MAX_ATTEMPTS_LIMIT);

  const zeroProvider = failingProvider('zero boom');
  const zeroResult = await service.invoke(zeroProvider, {
    feature: 'assistant',
    input: INPUT,
    maxAttempts: 0,
  });
  assert.equal(zeroProvider.calls, 1);
  assert.equal(zeroResult.job.attempts, 1);
});

test('ai_default_max_attempts config drives the default retry bound when caller omits it', async (t) => {
  const { db, service } = makeHarness();
  t.after(() => db.close());

  db.prepare(
    "INSERT INTO config (key, value, value_type, category) VALUES ('ai_default_max_attempts', '2', 'number', 'ai')",
  ).run();

  const provider = failingProvider('config boom');
  const result = await service.invoke(provider, {
    feature: 'meal_plan',
    input: { days: 3 },
  });

  assert.equal(provider.calls, 2);
  assert.equal(result.job.maxAttempts, 2);
  assert.equal(result.job.attempts, 2);
});

/* -------------------------------------------------------------------------- */
/* No partial output on failure                                               */
/* -------------------------------------------------------------------------- */

test('no partial output is returned or stored when all attempts fail', async (t) => {
  const { db, service, clock } = makeHarness();
  t.after(() => db.close());

  const partial = { ingredients: [{ name: 'rice', quantity: 1 }], complete: false };
  const provider = failingProvider('recognition service failed', {
    partialOutput: partial,
    onCall: () => clock.advance(10),
  });

  const result = await service.invoke(provider, {
    feature: 'image_recognition',
    input: { imageAttachmentId: 'att-1' },
    maxAttempts: 3,
  });

  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.outputRef, null);
  assert.equal('partialOutput' in result, false);
  assert.equal(result.job.output, null);
  assert.equal(result.job.outputRef, null);
  assert.equal(result.job.failureReason, 'recognition service failed');

  // Neither the JSON output column nor any side channel stores the partial data.
  const row = db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(result.job.id);
  assert.equal(row.output, null);
  assert.equal(row.output_ref, null);
  const serialized = JSON.stringify(row);
  assert.equal(serialized.includes('"complete":false'), false);
  assert.equal(JSON.stringify(result).includes('"complete":false'), false);
});

test('provider success without output is treated as a failure after bounded retries', async (t) => {
  const { db, service } = makeHarness();
  t.after(() => db.close());

  let calls = 0;
  const provider = {
    name: 'local',
    async generate() {
      calls += 1;
      return { ok: true };
    },
  };

  const result = await service.invoke(provider, {
    feature: 'assistant',
    input: INPUT,
    maxAttempts: 2,
  });

  assert.equal(calls, 2);
  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.match(result.failureReason, /without output/i);
});

test('a transient failure is retried and a later success yields output with attempt history recorded', async (t) => {
  const { db, service, clock } = makeHarness();
  t.after(() => db.close());

  let calls = 0;
  const provider = {
    name: 'local',
    async generate() {
      calls += 1;
      clock.advance(20);
      if (calls === 1) {
        return { ok: false, error: 'temporary timeout', partialOutput: { bad: true } };
      }
      return { ok: true, output: { plan: ['stew', 'rice'] }, usage: { tokensIn: 5, tokensOut: 5 } };
    },
  };

  const result = await service.invoke(provider, {
    feature: 'meal_plan',
    input: { days: 2 },
    maxAttempts: 3,
  });

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.output, { plan: ['stew', 'rice'] });
  assert.deepEqual(result.job.failureReasons, ['temporary timeout']);
  assert.equal(result.job.failureReason, null);
  assert.equal(result.job.durationMs, 40);
  assert.equal(result.job.estimatedCostMicros, 5 * 2 + 5 * 6);

  const attempts = service.listAttempts(result.job.id);
  assert.deepEqual(
    attempts.map((attempt) => [attempt.attempt, attempt.status, attempt.errorMessage]),
    [
      [1, 'failed', 'temporary timeout'],
      [2, 'success', null],
    ],
  );
  assert.equal(countRows(db, 'ai_jobs'), 1);
});

/* -------------------------------------------------------------------------- */
/* Deterministic input hashing                                                */
/* -------------------------------------------------------------------------- */

test('identical inputs produce the same input hash regardless of key order and nesting', () => {
  const a = {
    prompt: 'dinner',
    filters: { country: 'ir', category: 'stews', tags: ['herb', 'rice'] },
    servings: 4,
    optional: undefined,
  };
  const b = {
    servings: 4,
    filters: { tags: ['herb', 'rice'], category: 'stews', country: 'ir' },
    prompt: 'dinner',
  };

  const hashA = computeInputHash(a);
  const hashB = computeInputHash(b);
  assert.equal(hashA, hashB);
  assert.match(hashA, /^[0-9a-f]{64}$/);
  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.equal(canonicalJson(a), '{"filters":{"category":"stews","country":"ir","tags":["herb","rice"]},"prompt":"dinner","servings":4}');
});

test('different inputs and array order produce different hashes and hash is stable across services', async (t) => {
  const h1 = computeInputHash({ a: 1, b: 2 });
  const h2 = computeInputHash({ a: 1, b: 3 });
  const h3 = computeInputHash({ list: [1, 2] });
  const h4 = computeInputHash({ list: [2, 1] });
  assert.notEqual(h1, h2);
  assert.notEqual(h3, h4);
  assert.equal(computeInputHash({ a: 1, b: 2 }), h1);
  assert.equal(computeInputHash({ nested: { z: 1, a: [{ y: 2, x: 1 }] } }), computeInputHash({ nested: { a: [{ x: 1, y: 2 }], z: 1 } }));

  const first = makeHarness();
  const second = makeHarness();
  t.after(() => first.db.close());
  t.after(() => second.db.close());

  const input = { query: 'soup', locale: 'fa' };
  const r1 = await first.service.invoke(successProvider({ hi: 1 }), {
    feature: 'assistant',
    input,
    locale: 'fa',
  });
  const r2 = await second.service.invoke(successProvider({ hi: 1 }), {
    feature: 'assistant',
    input: { locale: 'fa', query: 'soup' },
    locale: 'fa',
  });

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.job.inputHash, r2.job.inputHash);
  assert.equal(r1.job.inputHash, computeInputHash(input));
});

/* -------------------------------------------------------------------------- */
/* Recognition corrections                                                    */
/* -------------------------------------------------------------------------- */

async function createRecognitionJob(service, clock) {
  const provider = successProvider(
    {
      items: [
        { name: 'rice', quantity: 200, unit: 'g' },
        { name: 'saffron', quantity: 1, unit: 'pinch' },
      ],
    },
    { onCall: () => clock.advance(50), usage: { tokensIn: 20, tokensOut: 10 } },
  );
  const result = await service.invoke(provider, {
    feature: 'image_recognition',
    input: { imageAttachmentId: 'att-photo-1' },
    userId: null,
    locale: 'en',
  });
  assert.equal(result.ok, true);
  return result.job;
}

test('user recognition corrections are persisted and associated with the job', async (t) => {
  const { db, service, clock } = makeHarness();
  t.after(() => db.close());

  const job = await createRecognitionJob(service, clock);
  const originalOutput = structuredClone(job.output);

  clock.advance(1000);
  const correction = service.recordRecognitionCorrection({
    jobId: job.id,
    userId: null,
    target: 'item:0',
    field: 'name',
    original: 'rice',
    corrected: 'basmati rice',
    note: 'User refined the recognised ingredient.',
  });

  assert.equal(correction.jobId, job.id);
  assert.equal(correction.target, 'item:0');
  assert.equal(correction.field, 'name');
  assert.equal(correction.original, 'rice');
  assert.equal(correction.corrected, 'basmati rice');
  assert.equal(correction.note, 'User refined the recognised ingredient.');
  assert.equal(correction.createdAt, '2026-12-30T10:00:01.050Z');

  // Second correction on the same job (different field, object value).
  const second = service.recordRecognitionCorrection({
    jobId: job.id,
    target: 'item:1',
    field: 'quantity',
    original: { value: 1, unit: 'pinch' },
    corrected: { value: 2, unit: 'pinch' },
  });
  assert.equal(second.jobId, job.id);
  assert.deepEqual(second.corrected, { value: 2, unit: 'pinch' });

  // Persisted and associated with the job, in insertion order.
  const listed = service.listRecognitionCorrections(job.id);
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.map((entry) => entry.id), [correction.id, second.id]);
  assert.ok(listed.every((entry) => entry.jobId === job.id));

  // Stored in SQLite and linked by job id.
  assert.equal(countRows(db, 'ai_recognition_corrections'), 2);
  const rows = db
    .prepare('SELECT * FROM ai_recognition_corrections WHERE job_id = ? ORDER BY id')
    .all(job.id);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].field, 'name');
  assert.equal(rows[0].corrected_value, '"basmati rice"');
  assert.equal(rows[0].original_value, '"rice"');

  // The original job output is preserved unchanged; corrections are additive.
  const reloaded = service.getJob(job.id);
  assert.deepEqual(reloaded.output, originalOutput);
  assert.equal(reloaded.status, 'success');

  // Other jobs do not see these corrections.
  const otherJob = await createRecognitionJob(service, clock);
  assert.deepEqual(service.listRecognitionCorrections(otherJob.id), []);
});

test('recognition corrections reject non-recognition jobs and unknown jobs', async (t) => {
  const { db, service, clock } = makeHarness();
  t.after(() => db.close());

  const assistant = await service.invoke(successProvider({ answer: 'hi' }, { onCall: () => clock.advance(1) }), {
    feature: 'assistant',
    input: { q: 'hi' },
  });
  assert.equal(assistant.ok, true);

  assert.throws(
    () =>
      service.recordRecognitionCorrection({
        jobId: assistant.job.id,
        original: 'a',
        corrected: 'b',
      }),
    (error) => {
      assert.ok(error instanceof AiJobsError);
      assert.equal(isAiJobsError(error), true);
      assert.equal(error.code, 'INVALID_CORRECTION');
      return true;
    },
  );

  assert.throws(
    () =>
      service.recordRecognitionCorrection({
        jobId: 9999,
        original: 'a',
        corrected: 'b',
      }),
    (error) => isAiJobsError(error) && error.code === 'JOB_NOT_FOUND',
  );

  assert.throws(
    () =>
      service.recordRecognitionCorrection({
        jobId: assistant.job.id,
        original: 'a',
        corrected: undefined,
      }),
    (error) => isAiJobsError(error) && error.code === 'INVALID_CORRECTION',
  );
});

/* -------------------------------------------------------------------------- */
/* Validation and listing                                                     */
/* -------------------------------------------------------------------------- */

test('invalid feature, locale and non-serialisable input are rejected before any job is written', async (t) => {
  const { db, service } = makeHarness();
  t.after(() => db.close());

  const provider = successProvider({ ok: true });

  await assert.rejects(
    service.invoke(provider, { feature: 'video_generation', input: INPUT }),
    (error) => isAiJobsError(error) && error.code === 'INVALID_FEATURE',
  );
  await assert.rejects(
    service.invoke(provider, { feature: 'assistant', input: INPUT, locale: 'de' }),
    (error) => isAiJobsError(error) && error.code === 'INVALID_LOCALE',
  );

  const circular = {};
  circular.self = circular;
  await assert.rejects(
    service.invoke(provider, { feature: 'assistant', input: circular }),
    (error) => isAiJobsError(error) && error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    service.invoke(provider, { feature: 'assistant', input: { n: Number.NaN } }),
    (error) => isAiJobsError(error) && error.code === 'INVALID_INPUT',
  );

  assert.equal(provider.calls, 0);
  assert.equal(countRows(db, 'ai_jobs'), 0);
});

test('jobs can be listed and filtered by user, feature and status', async (t) => {
  const { db, service, clock } = makeHarness();
  t.after(() => db.close());

  const ok = await service.invoke(successProvider({ a: 1 }, { onCall: () => clock.advance(5) }), {
    feature: 'assistant',
    input: { q: 'one' },
  });
  const failed = await service.invoke(failingProvider('bad', { onCall: () => clock.advance(5) }), {
    feature: 'meal_plan',
    input: { days: 1 },
    maxAttempts: 1,
  });
  await service.invoke(successProvider({ b: 2 }, { onCall: () => clock.advance(5) }), {
    feature: 'assistant',
    input: { q: 'two' },
  });

  assert.equal(service.listJobs().length, 3);
  assert.equal(service.listJobs({ feature: 'assistant' }).length, 2);
  const failures = service.listJobs({ status: 'failed' });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].id, failed.job.id);
  const successes = service.listJobs({ status: 'success' });
  assert.equal(successes.length, 2);
  assert.ok(successes.some((job) => job.id === ok.job.id));
  assert.equal(service.listJobs({ limit: 1 }).length, 1);
});

test('createAiJobsService factory returns a ready service and schema columns are upgraded idempotently', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  runMigrations(db);

  // Constructing the service twice must be idempotent (schema upgrades are safe).
  const first = createAiJobsService(db);
  const second = createAiJobsService(db);
  assert.ok(first instanceof AiJobsService);
  assert.ok(second instanceof AiJobsService);

  const result = await first.invoke(successProvider({ ok: 1 }), {
    feature: 'assistant',
    input: { hello: 'world' },
  });
  assert.equal(result.ok, true);
  const reloaded = second.getJob(result.job.id);
  assert.equal(reloaded.inputHash, result.job.inputHash);
  assert.equal(reloaded.status, 'success');
});
