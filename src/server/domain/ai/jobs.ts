/**
 * AI generation job recording, bounded retries and failure handling
 * (PRD sections 6-10, 16, 29).
 *
 * Every AI cooking-tool invocation goes through a provider-agnostic
 * `AiGenerationProvider` adapter and is persisted as exactly one row in the
 * canonical `ai_jobs` table (migration 0006). The job records:
 *
 *  - the feature (`assistant`, `recipe_generation`, `substitution`,
 *    `meal_plan`, `image_recognition`),
 *  - the final status (`success` in the domain, stored as `succeeded` to match
 *    the schema CHECK constraint, or `failed`),
 *  - a deterministic SHA-256 hash of the canonicalised input,
 *  - an output reference derived from the provider or the output content,
 *  - the wall-clock duration in milliseconds and the estimated cost in micros,
 *  - every attempt with its failure reason in `ai_job_attempts`.
 *
 * Retries are bounded (never infinite): a failing provider is called at most
 * `maxAttempts` times (default 3, configurable through `ai_default_max_attempts`
 * and hard-capped). When every attempt fails, the caller receives `ok: false`
 * with `output: null`; any partial output a provider might attach to a failed
 * result is discarded and never returned or stored.
 *
 * User corrections to image-recognition output are stored separately in
 * `ai_recognition_corrections`, linked to the originating job, so the original
 * provider output is preserved while corrections remain reviewable.
 *
 * Storage notes:
 *  - The module never opens a connection; callers pass an open `DatabaseSync`
 *    that has the project migrations applied (the `ai_jobs` table is owned by
 *    migration 0006).
 *  - Migration 0006 predates the job-recording columns `input_hash`,
 *    `output_ref` and `duration_ms`; they are added idempotently on first use
 *    so existing databases upgrade without editing an applied migration.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import type { LocaleCode } from '../../i18n/locale.ts';

/* -------------------------------------------------------------------------- */
/* Public types                                                               */
/* -------------------------------------------------------------------------- */

/** AI features stored in `ai_jobs.type`. */
export const AI_JOB_FEATURES = [
  'assistant',
  'recipe_generation',
  'substitution',
  'meal_plan',
  'image_recognition',
] as const;

export type AiJobFeature = (typeof AI_JOB_FEATURES)[number];

/** Domain-visible job status. The database stores `success` as `succeeded`. */
export type AiJobStatus = 'queued' | 'running' | 'success' | 'failed';

/** Default attempts for a job when neither the caller nor `config` overrides it. */
export const DEFAULT_MAX_ATTEMPTS = 3;

/** Hard upper bound on attempts, regardless of caller or configuration input. */
export const MAX_ATTEMPTS_LIMIT = 10;

/** Config key (seeded by the seed script) holding the default retry bound. */
export const DEFAULT_MAX_ATTEMPTS_CONFIG_KEY = 'ai_default_max_attempts';

/** Local deterministic cost rates, in micros per token. */
export const DEFAULT_COST_RATES = Object.freeze({
  microsPerInputToken: 2,
  microsPerOutputToken: 6,
});

export interface CostRates {
  readonly microsPerInputToken: number;
  readonly microsPerOutputToken: number;
}

export interface AiGenerationUsage {
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  /** Explicit cost in micros. When omitted the local rate table is used. */
  readonly costMicros?: number;
}

export interface AiGenerationRequest {
  readonly jobId: number;
  readonly feature: AiJobFeature;
  readonly input: unknown;
  readonly inputHash: string;
  readonly locale: LocaleCode;
  /** 1-based attempt number. */
  readonly attempt: number;
  readonly maxAttempts: number;
}

export interface AiGenerationSuccess<T = unknown> {
  readonly ok: true;
  readonly output: T;
  readonly outputRef?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly usage?: AiGenerationUsage;
}

export interface AiGenerationFailure {
  readonly ok: false;
  /** Human-readable reason recorded on the job and the attempt row. */
  readonly error?: string;
  readonly errorMessage?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly usage?: AiGenerationUsage;
  /**
   * Optional partial output a misbehaving provider might attach. It is
   * deliberately ignored: partial output is never returned or persisted.
   */
  readonly partialOutput?: unknown;
}

export type AiGenerationResult<T = unknown> =
  | AiGenerationSuccess<T>
  | AiGenerationFailure;

/**
 * Provider-agnostic adapter interface. The product ships only a deterministic
 * local implementation; tests inject fakes that conform to this shape.
 */
export interface AiGenerationProvider {
  readonly name: string;
  readonly model?: string;
  generate(
    request: AiGenerationRequest,
  ): AiGenerationResult | Promise<AiGenerationResult>;
}

export interface AiJob {
  readonly id: number;
  readonly userId: number | null;
  readonly feature: AiJobFeature;
  readonly status: AiJobStatus;
  readonly provider: string;
  readonly model: string;
  readonly locale: LocaleCode;
  readonly input: unknown;
  readonly inputHash: string;
  readonly outputRef: string | null;
  /** Parsed output data; `null` unless status is `success`. */
  readonly output: unknown | null;
  readonly failureReason: string | null;
  /** Failure reasons for every failed attempt, in attempt order. */
  readonly failureReasons: readonly string[];
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly durationMs: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly estimatedCostMicros: number;
  readonly recipeId: number | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly updatedAt: string;
}

export interface AiJobAttempt {
  readonly id: number;
  readonly jobId: number;
  readonly attempt: number;
  readonly status: 'success' | 'failed';
  readonly errorMessage: string | null;
  readonly durationMs: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly createdAt: string;
}

export interface RecognitionCorrectionInput {
  readonly jobId: number;
  readonly userId?: number | null;
  /** Which recognised item the correction applies to (e.g. `item:0`). */
  readonly target?: string | null;
  /** Which field was corrected (e.g. `name`, `quantity`, `unit`). */
  readonly field?: string;
  readonly original: unknown;
  readonly corrected: unknown;
  readonly note?: string | null;
}

export interface RecognitionCorrection {
  readonly id: number;
  readonly jobId: number;
  readonly userId: number | null;
  readonly target: string | null;
  readonly field: string;
  readonly original: unknown;
  readonly corrected: unknown;
  readonly note: string | null;
  readonly createdAt: string;
}

export interface AiInvocationParams {
  readonly feature: AiJobFeature;
  readonly input: unknown;
  readonly userId?: number | null;
  readonly locale?: LocaleCode;
  readonly recipeId?: number | null;
  /** Requested attempt bound; clamped to [1, MAX_ATTEMPTS_LIMIT]. */
  readonly maxAttempts?: number;
  readonly provider?: string;
  readonly model?: string;
}

export interface AiInvocationSuccess<T = unknown> {
  readonly ok: true;
  readonly status: 'success';
  readonly job: AiJob;
  readonly output: T;
  readonly outputRef: string;
  readonly attempts: number;
  readonly durationMs: number;
  readonly estimatedCostMicros: number;
}

export interface AiInvocationFailure {
  readonly ok: false;
  readonly status: 'failed';
  readonly job: AiJob;
  /** Always `null`: partial output is never returned to callers. */
  readonly output: null;
  readonly outputRef: null;
  readonly attempts: number;
  readonly durationMs: number;
  readonly estimatedCostMicros: number;
  readonly failureReason: string;
  readonly failureReasons: readonly string[];
}

export type AiInvocationResult<T = unknown> =
  | AiInvocationSuccess<T>
  | AiInvocationFailure;

export interface AiJobListFilter {
  readonly userId?: number;
  readonly feature?: AiJobFeature;
  readonly status?: 'success' | 'failed';
  readonly limit?: number;
}

export interface AiJobsServiceOptions {
  /** Injectable clock used for timestamps and durations. */
  readonly now?: () => Date;
  /** Default attempt bound when neither params nor config provide one. */
  readonly defaultMaxAttempts?: number;
  /** Upper bound on attempts. Defaults to MAX_ATTEMPTS_LIMIT. */
  readonly maxAttemptsLimit?: number;
  readonly costRates?: Partial<CostRates>;
  /** Fallback provider/model labels when neither provider nor response set them. */
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type AiJobsErrorCode =
  | 'INVALID_FEATURE'
  | 'INVALID_INPUT'
  | 'INVALID_LOCALE'
  | 'INVALID_ATTEMPTS'
  | 'JOB_NOT_FOUND'
  | 'INVALID_CORRECTION'
  | 'AI_JOBS_TABLE_MISSING';

export class AiJobsError extends Error {
  readonly code: AiJobsErrorCode;

  constructor(code: AiJobsErrorCode, message: string) {
    super(message);
    this.name = 'AiJobsError';
    this.code = code;
  }
}

export function isAiJobsError(value: unknown): value is AiJobsError {
  return value instanceof AiJobsError;
}

/* -------------------------------------------------------------------------- */
/* Deterministic hashing and cost estimation                                  */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function canonicalize(value: unknown, ancestors: Set<object>): string {
  if (value === null) return 'null';

  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new AiJobsError(
          'INVALID_INPUT',
          'AI job input contains a non-finite number.',
        );
      }
      // JSON.stringify normalises -0 to 0.
      return JSON.stringify(value);
    case 'bigint':
      throw new AiJobsError(
        'INVALID_INPUT',
        'AI job input cannot contain BigInt values.',
      );
    case 'undefined':
      throw new AiJobsError(
        'INVALID_INPUT',
        'AI job input must be JSON-serialisable (found undefined).',
      );
    case 'function':
    case 'symbol':
      throw new AiJobsError(
        'INVALID_INPUT',
        `AI job input cannot contain ${typeof value} values.`,
      );
    default:
      break;
  }

  const object = value as object;

  if (object instanceof Date) {
    if (Number.isNaN(object.getTime())) {
      throw new AiJobsError('INVALID_INPUT', 'AI job input contains an invalid Date.');
    }
    return JSON.stringify(object.toISOString());
  }

  if (ancestors.has(object)) {
    throw new AiJobsError(
      'INVALID_INPUT',
      'AI job input contains a circular reference.',
    );
  }

  ancestors.add(object);
  try {
    if (Array.isArray(object)) {
      const items = object.map((item) =>
        item === undefined ? 'null' : canonicalize(item, ancestors),
      );
      return `[${items.join(',')}]`;
    }

    if (!isPlainObject(object) && Object.getPrototypeOf(object) !== null) {
      // Non-plain objects are serialised through their enumerable own keys so
      // identical logical inputs still hash deterministically.
      const toJSON = (object as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === 'function') {
        return canonicalize(
          (toJSON as () => unknown).call(object),
          ancestors,
        );
      }
    }

    const record = object as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const entries: string[] = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue; // same omission rule as JSON.stringify
      entries.push(`${JSON.stringify(key)}:${canonicalize(entry, ancestors)}`);
    }
    return `{${entries.join(',')}}`;
  } finally {
    ancestors.delete(object);
  }
}

/**
 * Produces a stable JSON string for any JSON-compatible value: object keys are
 * sorted lexicographically at every depth, arrays keep their order, `undefined`
 * object properties are omitted, and non-finite numbers / cycles are rejected.
 */
export function canonicalJson(value: unknown): string {
  return canonicalize(value, new Set<object>());
}

/**
 * Deterministic input hash: SHA-256 (hex) over the canonical JSON encoding of
 * the input. Identical logical inputs hash identically regardless of object
 * key insertion order.
 */
export function computeInputHash(input: unknown): string {
  return createHash('sha256').update(canonicalJson(input), 'utf8').digest('hex');
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sanitizeCount(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/** Rough token estimate for text that has no provider-reported usage. */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

/** Deterministic local cost estimate in micros. */
export function estimateCostMicros(
  tokensIn: number,
  tokensOut: number,
  rates: CostRates = DEFAULT_COST_RATES,
): number {
  const input = sanitizeCount(tokensIn);
  const output = sanitizeCount(tokensOut);
  return (
    input * sanitizeCount(rates.microsPerInputToken) +
    output * sanitizeCount(rates.microsPerOutputToken)
  );
}

/* -------------------------------------------------------------------------- */
/* Schema helpers                                                             */
/* -------------------------------------------------------------------------- */

const JOBS_TABLE = 'ai_jobs';
const ATTEMPTS_TABLE = 'ai_job_attempts';
const CORRECTIONS_TABLE = 'ai_recognition_corrections';

/** Extra columns added to `ai_jobs` when an older database lacks them. */
const JOB_EXTRA_COLUMNS: readonly { name: string; ddl: string }[] = [
  { name: 'input_hash', ddl: 'input_hash TEXT' },
  { name: 'output_ref', ddl: 'output_ref TEXT' },
  { name: 'duration_ms', ddl: 'duration_ms INTEGER NOT NULL DEFAULT 0' },
];

const ATTEMPTS_DDL = `
CREATE TABLE IF NOT EXISTS ${ATTEMPTS_TABLE} (
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES ${JOBS_TABLE} (id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  status TEXT NOT NULL CHECK (status IN ('success', 'failed')),
  error_message TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  tokens_in INTEGER NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out INTEGER NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  created_at TEXT NOT NULL,
  UNIQUE (job_id, attempt)
);
CREATE INDEX IF NOT EXISTS idx_ai_job_attempts_job
  ON ${ATTEMPTS_TABLE} (job_id, attempt);
`;

const CORRECTIONS_DDL = `
CREATE TABLE IF NOT EXISTS ${CORRECTIONS_TABLE} (
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES ${JOBS_TABLE} (id) ON DELETE CASCADE,
  user_id INTEGER,
  target TEXT,
  field TEXT NOT NULL DEFAULT 'value',
  original_value TEXT,
  corrected_value TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_recognition_corrections_job
  ON ${CORRECTIONS_TABLE} (job_id, id);
`;

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row !== undefined;
}

function ensureSchema(db: DatabaseSync): void {
  if (!tableExists(db, JOBS_TABLE)) {
    throw new AiJobsError(
      'AI_JOBS_TABLE_MISSING',
      'The ai_jobs table is missing. Apply the project migrations before using AI jobs.',
    );
  }

  const columns = new Set(
    db
      .prepare(`PRAGMA table_info(${JOBS_TABLE})`)
      .all()
      .map((row) => String((row as Record<string, unknown>).name)),
  );
  for (const column of JOB_EXTRA_COLUMNS) {
    if (!columns.has(column.name)) {
      db.exec(`ALTER TABLE ${JOBS_TABLE} ADD COLUMN ${column.ddl}`);
    }
  }

  db.exec(ATTEMPTS_DDL);
  db.exec(CORRECTIONS_DDL);
}

/* -------------------------------------------------------------------------- */
/* Row mapping                                                                */
/* -------------------------------------------------------------------------- */

type Row = Record<string, unknown>;

function stringOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function numberOr(value: unknown, fallback: number): number {
  const numeric = numberOrNull(value);
  return numeric === null ? fallback : numeric;
}

function mapDbStatus(value: unknown): AiJobStatus {
  switch (value) {
    case 'queued':
      return 'queued';
    case 'running':
      return 'running';
    case 'succeeded':
      return 'success';
    default:
      return 'failed';
  }
}

function dbStatusForDomain(status: 'success' | 'failed'): 'succeeded' | 'failed' {
  return status === 'success' ? 'succeeded' : 'failed';
}

function safeParseJson(text: unknown): unknown {
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function validateFeature(feature: unknown): AiJobFeature {
  if (
    typeof feature !== 'string' ||
    !(AI_JOB_FEATURES as readonly string[]).includes(feature)
  ) {
    throw new AiJobsError(
      'INVALID_FEATURE',
      `Unknown AI job feature "${String(feature)}". Expected one of: ${AI_JOB_FEATURES.join(', ')}.`,
    );
  }
  return feature as AiJobFeature;
}

function validateLocale(locale: unknown): LocaleCode {
  if (locale === undefined) return 'en';
  if (locale !== 'en' && locale !== 'fa') {
    throw new AiJobsError(
      'INVALID_LOCALE',
      `Unsupported locale "${String(locale)}". Expected "en" or "fa".`,
    );
  }
  return locale;
}

function validateOptionalUserId(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new AiJobsError('INVALID_INPUT', 'userId must be an integer or null.');
  }
  return value;
}

function validateOptionalRecipeId(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new AiJobsError('INVALID_INPUT', 'recipeId must be an integer or null.');
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Service                                                                    */
/* -------------------------------------------------------------------------- */

export class AiJobsService {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private readonly defaultMaxAttempts: number;
  private readonly maxAttemptsLimit: number;
  private readonly costRates: CostRates;
  private readonly defaultProvider: string;
  private readonly defaultModel: string;

  constructor(db: DatabaseSync, options: AiJobsServiceOptions = {}) {
    this.db = db;
    this.clock = options.now ?? (() => new Date());
    this.defaultMaxAttempts = options.defaultMaxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.maxAttemptsLimit = Math.max(
      1,
      Math.min(
        MAX_ATTEMPTS_LIMIT * 5,
        Math.floor(options.maxAttemptsLimit ?? MAX_ATTEMPTS_LIMIT),
      ),
    );
    this.costRates = {
      microsPerInputToken:
        options.costRates?.microsPerInputToken ?? DEFAULT_COST_RATES.microsPerInputToken,
      microsPerOutputToken:
        options.costRates?.microsPerOutputToken ??
        DEFAULT_COST_RATES.microsPerOutputToken,
    };
    this.defaultProvider = options.defaultProvider ?? 'local';
    this.defaultModel = options.defaultModel ?? 'local-deterministic';

    ensureSchema(db);
  }

  /* ----------------------------- configuration ---------------------------- */

  private resolveMaxAttempts(requested: number | undefined): number {
    let candidate: number;
    if (requested !== undefined) {
      candidate = requested;
    } else {
      const configured = this.readConfiguredMaxAttempts();
      candidate = configured ?? this.defaultMaxAttempts;
    }
    if (typeof candidate !== 'number' || !Number.isFinite(candidate)) {
      throw new AiJobsError(
        'INVALID_ATTEMPTS',
        'maxAttempts must be a finite number.',
      );
    }
    return Math.max(1, Math.min(this.maxAttemptsLimit, Math.floor(candidate)));
  }

  private readConfiguredMaxAttempts(): number | null {
    if (!tableExists(this.db, 'config')) return null;
    const row = this.db
      .prepare('SELECT value FROM config WHERE key = ?')
      .get(DEFAULT_MAX_ATTEMPTS_CONFIG_KEY) as Row | undefined;
    if (row === undefined) return null;
    const parsed = Number(String(row.value));
    if (!Number.isFinite(parsed) || parsed < 1) return null;
    return Math.floor(parsed);
  }

  /* ------------------------------- invocation ------------------------------ */

  /**
   * Invokes a provider for one AI generation and records it as one job.
   *
   * Never throws for provider failures: the job is recorded as `failed`, every
   * failed attempt is stored with its reason, and the result has `ok: false`
   * and `output: null`. Input/configuration errors still throw `AiJobsError`.
   */
  async invoke<T = unknown>(
    provider: AiGenerationProvider,
    params: AiInvocationParams,
  ): Promise<AiInvocationResult<T>> {
    if (provider === null || typeof provider !== 'object') {
      throw new AiJobsError('INVALID_INPUT', 'An AI provider adapter is required.');
    }
    if (typeof provider.generate !== 'function') {
      throw new AiJobsError('INVALID_INPUT', 'Provider must expose generate().');
    }

    const feature = validateFeature(params.feature);
    const locale = validateLocale(params.locale);
    const userId = validateOptionalUserId(params.userId);
    const recipeId = validateOptionalRecipeId(params.recipeId);
    const maxAttempts = this.resolveMaxAttempts(params.maxAttempts);

    const canonicalInput = canonicalJson(params.input);
    if (canonicalInput === 'undefined') {
      throw new AiJobsError('INVALID_INPUT', 'AI job input is required.');
    }
    const inputHash = computeInputHash(params.input);

    const providerName =
      params.provider?.trim() ||
      (typeof provider.name === 'string' && provider.name.trim() !== ''
        ? provider.name.trim()
        : this.defaultProvider);
    const modelName =
      params.model?.trim() ||
      (typeof provider.model === 'string' && provider.model.trim() !== ''
        ? provider.model.trim()
        : this.defaultModel);

    const startTime = this.clock();
    const startedAt = startTime.toISOString();
    const insert = this.db
      .prepare(
        `INSERT INTO ${JOBS_TABLE}
           (user_id, type, status, provider, model, locale, input, input_hash,
            attempts, max_attempts, recipe_id, created_at, started_at, updated_at)
         VALUES (?, ?, 'running', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        userId,
        feature,
        providerName,
        modelName,
        locale,
        canonicalInput,
        inputHash,
        maxAttempts,
        recipeId,
        startedAt,
        startedAt,
        startedAt,
      );
    const jobId = Number(insert.lastInsertRowid);

    const failureReasons: string[] = [];
    let attempts = 0;
    let totalTokensIn = 0;
    let totalTokensOut = 0;
    let explicitCostMicros = 0;
    let hasExplicitCost = false;
    let resolvedProvider = providerName;
    let resolvedModel = modelName;

    const finalizeFailure = (): AiInvocationFailure => {
      const completedAt = this.clock().toISOString();
      const durationMs = Math.max(
        0,
        new Date(completedAt).getTime() - startTime.getTime(),
      );
      const failureReason =
        failureReasons[failureReasons.length - 1] ?? 'AI provider failed.';
      const estimatedCostMicros = hasExplicitCost
        ? explicitCostMicros
        : estimateCostMicros(totalTokensIn, totalTokensOut, this.costRates);

      this.db
        .prepare(
          `UPDATE ${JOBS_TABLE}
              SET status = 'failed',
                  provider = ?,
                  model = ?,
                  output = NULL,
                  output_ref = NULL,
                  error_message = ?,
                  attempts = ?,
                  tokens_in = ?,
                  tokens_out = ?,
                  cost_micros = ?,
                  duration_ms = ?,
                  completed_at = ?,
                  updated_at = ?
            WHERE id = ?`,
        )
        .run(
          resolvedProvider,
          resolvedModel,
          failureReason,
          attempts,
          totalTokensIn,
          totalTokensOut,
          estimatedCostMicros,
          durationMs,
          completedAt,
          completedAt,
          jobId,
        );

      const job = this.getJob(jobId);
      return {
        ok: false,
        status: 'failed',
        job,
        output: null,
        outputRef: null,
        attempts,
        durationMs,
        estimatedCostMicros,
        failureReason,
        failureReasons: Object.freeze([...failureReasons]),
      };
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const attemptStart = this.clock();
      const attemptStartMs = attemptStart.getTime();
      let response: unknown;
      let attemptTokensIn = 0;
      let attemptTokensOut = 0;
      let attemptCostMicros: number | null = null;

      const recordAttempt = (
        status: 'success' | 'failed',
        errorMessage: string | null,
      ): void => {
        const attemptCompleted = this.clock();
        const attemptDuration = Math.max(
          0,
          attemptCompleted.getTime() - attemptStartMs,
        );
        this.db
          .prepare(
            `INSERT INTO ${ATTEMPTS_TABLE}
               (job_id, attempt, status, error_message, duration_ms,
                tokens_in, tokens_out, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            jobId,
            attempt,
            status,
            errorMessage,
            attemptDuration,
            attemptTokensIn,
            attemptTokensOut,
            attemptCompleted.toISOString(),
          );
      };

      try {
        response = await provider.generate({
          jobId,
          feature,
          input: params.input,
          inputHash,
          locale,
          attempt,
          maxAttempts,
        });
      } catch (error) {
        const message =
          error instanceof Error && error.message.trim() !== ''
            ? error.message
            : String(error ?? 'Unknown provider error');
        attempts = attempt;
        failureReasons.push(message);
        recordAttempt('failed', message);
        continue;
      }

      attempts = attempt;

      if (response === null || response === undefined || typeof response !== 'object') {
        const message = 'Provider returned no result.';
        failureReasons.push(message);
        recordAttempt('failed', message);
        continue;
      }

      const result = response as Partial<AiGenerationSuccess<T>> &
        Partial<AiGenerationFailure>;

      // Account for usage reported on any response (successful or failed).
      const usage = result.usage;
      if (usage !== undefined && usage !== null && typeof usage === 'object') {
        attemptTokensIn = sanitizeCount(usage.tokensIn);
        attemptTokensOut = sanitizeCount(usage.tokensOut);
        totalTokensIn += attemptTokensIn;
        totalTokensOut += attemptTokensOut;
        if (
          typeof usage.costMicros === 'number' &&
          Number.isFinite(usage.costMicros) &&
          usage.costMicros >= 0
        ) {
          attemptCostMicros = Math.floor(usage.costMicros);
          explicitCostMicros += attemptCostMicros;
          hasExplicitCost = true;
        }
      }

      if (
        typeof result.provider === 'string' &&
        result.provider.trim() !== ''
      ) {
        resolvedProvider = result.provider.trim();
      }
      if (typeof result.model === 'string' && result.model.trim() !== '') {
        resolvedModel = result.model.trim();
      }

      if (result.ok !== true) {
        const rawReason = result.error ?? result.errorMessage;
        const message =
          typeof rawReason === 'string' && rawReason.trim() !== ''
            ? rawReason.trim()
            : 'Provider reported a failed generation.';
        // Any `partialOutput` on the failure is deliberately dropped.
        failureReasons.push(message);
        recordAttempt('failed', message);
        continue;
      }

      if (result.output === undefined) {
        const message = 'Provider returned a success result without output.';
        failureReasons.push(message);
        recordAttempt('failed', message);
        continue;
      }

      let canonicalOutput: string;
      try {
        canonicalOutput = canonicalJson(result.output);
      } catch (error) {
        const message =
          error instanceof AiJobsError
            ? `Provider output is not serialisable: ${error.message}`
            : 'Provider output is not serialisable.';
        failureReasons.push(message);
        recordAttempt('failed', message);
        continue;
      }

      // Successful completion.
      const outputHash = sha256Hex(canonicalOutput);
      const providerRef =
        typeof result.outputRef === 'string' && result.outputRef.trim() !== ''
          ? result.outputRef.trim()
          : null;
      const outputRef = providerRef ?? `ai_${feature}_${outputHash.slice(0, 16)}`;

      if (attemptTokensIn === 0 && attemptTokensOut === 0) {
        // No provider-reported usage: derive a deterministic local estimate.
        totalTokensIn += estimateTokens(canonicalInput);
        totalTokensOut += estimateTokens(canonicalOutput);
      }
      const estimatedCostMicros = hasExplicitCost
        ? explicitCostMicros
        : estimateCostMicros(totalTokensIn, totalTokensOut, this.costRates);

      const completedAt = this.clock().toISOString();
      const durationMs = Math.max(
        0,
        new Date(completedAt).getTime() - startTime.getTime(),
      );

      recordAttempt('success', null);

      this.db
        .prepare(
          `UPDATE ${JOBS_TABLE}
              SET status = 'succeeded',
                  provider = ?,
                  model = ?,
                  output = ?,
                  output_ref = ?,
                  error_message = NULL,
                  attempts = ?,
                  tokens_in = ?,
                  tokens_out = ?,
                  cost_micros = ?,
                  duration_ms = ?,
                  completed_at = ?,
                  updated_at = ?
            WHERE id = ?`,
        )
        .run(
          resolvedProvider,
          resolvedModel,
          canonicalOutput,
          outputRef,
          attempts,
          totalTokensIn,
          totalTokensOut,
          estimatedCostMicros,
          durationMs,
          completedAt,
          completedAt,
          jobId,
        );

      const job = this.getJob(jobId);
      return {
        ok: true,
        status: 'success',
        job,
        output: result.output as T,
        outputRef,
        attempts,
        durationMs,
        estimatedCostMicros,
      };
    }

    return finalizeFailure();
  }

  /* --------------------------------- reads --------------------------------- */

  getJob(jobId: number): AiJob {
    const row = this.db
      .prepare(`SELECT * FROM ${JOBS_TABLE} WHERE id = ?`)
      .get(jobId) as Row | undefined;
    if (row === undefined) {
      throw new AiJobsError('JOB_NOT_FOUND', `AI job ${jobId} was not found.`);
    }
    return this.mapJob(row);
  }

  listJobs(filter: AiJobListFilter = {}): AiJob[] {
    const where: string[] = [];
    const values: (string | number)[] = [];

    if (filter.userId !== undefined) {
      where.push('user_id = ?');
      values.push(filter.userId);
    }
    if (filter.feature !== undefined) {
      where.push('type = ?');
      values.push(validateFeature(filter.feature));
    }
    if (filter.status !== undefined) {
      where.push('status = ?');
      values.push(dbStatusForDomain(filter.status));
    }

    const limit =
      filter.limit === undefined ? 100 : Math.max(1, Math.min(500, Math.floor(filter.limit)));
    const sql =
      `SELECT * FROM ${JOBS_TABLE}` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY id DESC LIMIT ?`;
    values.push(limit);

    return (this.db.prepare(sql).all(...values) as Row[]).map((row) =>
      this.mapJob(row),
    );
  }

  listAttempts(jobId: number): AiJobAttempt[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${ATTEMPTS_TABLE} WHERE job_id = ? ORDER BY attempt ASC, id ASC`,
      )
      .all(jobId) as Row[];
    return rows.map((row) => ({
      id: numberOr(row.id, 0),
      jobId: numberOr(row.job_id, 0),
      attempt: numberOr(row.attempt, 0),
      status: row.status === 'success' ? 'success' : 'failed',
      errorMessage: stringOrNull(row.error_message),
      durationMs: numberOr(row.duration_ms, 0),
      tokensIn: numberOr(row.tokens_in, 0),
      tokensOut: numberOr(row.tokens_out, 0),
      createdAt: String(row.created_at ?? ''),
    }));
  }

  private mapJob(row: Row): AiJob {
    const id = numberOr(row.id, 0);
    const status = mapDbStatus(row.status);
    const outputText = stringOrNull(row.output);
    const parsedOutput =
      status === 'success' && outputText !== null
        ? safeParseJson(outputText)
        : null;
    const storedHash = stringOrNull(row.input_hash);
    let inputHash = storedHash;
    if (inputHash === null) {
      const parsedInput = safeParseJson(row.input);
      try {
        inputHash = computeInputHash(parsedInput === null ? null : parsedInput);
      } catch {
        inputHash = '';
      }
    }
    const attempts = this.listAttempts(id);
    return {
      id,
      userId: numberOrNull(row.user_id),
      feature: row.type as AiJobFeature,
      status,
      provider: String(row.provider ?? this.defaultProvider),
      model: String(row.model ?? this.defaultModel),
      locale: (row.locale === 'fa' ? 'fa' : 'en') as LocaleCode,
      input: safeParseJson(row.input),
      inputHash,
      outputRef: stringOrNull(row.output_ref),
      output: parsedOutput,
      failureReason: stringOrNull(row.error_message),
      failureReasons: attempts
        .filter((attempt) => attempt.status === 'failed' && attempt.errorMessage !== null)
        .map((attempt) => attempt.errorMessage as string),
      attempts: numberOr(row.attempts, 0),
      maxAttempts: numberOr(row.max_attempts, 0),
      durationMs: numberOr(row.duration_ms, 0),
      tokensIn: numberOr(row.tokens_in, 0),
      tokensOut: numberOr(row.tokens_out, 0),
      estimatedCostMicros: numberOr(row.cost_micros, 0),
      recipeId: numberOrNull(row.recipe_id),
      createdAt: String(row.created_at ?? ''),
      startedAt: stringOrNull(row.started_at),
      completedAt: stringOrNull(row.completed_at),
      updatedAt: String(row.updated_at ?? ''),
    };
  }

  /* ------------------------- recognition corrections ----------------------- */

  /**
   * Persists a user correction to an image-recognition job's output. The
   * original job output is left untouched; the correction row references the
   * job so reviewers can see exactly what the user changed.
   */
  recordRecognitionCorrection(
    input: RecognitionCorrectionInput,
  ): RecognitionCorrection {
    if (input === null || typeof input !== 'object') {
      throw new AiJobsError('INVALID_CORRECTION', 'A correction payload is required.');
    }
    if (typeof input.jobId !== 'number' || !Number.isInteger(input.jobId)) {
      throw new AiJobsError('INVALID_CORRECTION', 'jobId must be an integer.');
    }
    if (input.corrected === undefined) {
      throw new AiJobsError('INVALID_CORRECTION', 'corrected value is required.');
    }

    const job = this.getJob(input.jobId);
    if (job.feature !== 'image_recognition') {
      throw new AiJobsError(
        'INVALID_CORRECTION',
        `Corrections can only be recorded for image_recognition jobs (job ${job.id} is ${job.feature}).`,
      );
    }

    const userId = validateOptionalUserId(input.userId);
    const field =
      typeof input.field === 'string' && input.field.trim() !== ''
        ? input.field.trim()
        : 'value';
    const target =
      typeof input.target === 'string' && input.target.trim() !== ''
        ? input.target.trim()
        : null;
    const note =
      typeof input.note === 'string' && input.note.trim() !== ''
        ? input.note.trim()
        : null;

    const originalText =
      input.original === undefined ? 'null' : canonicalJson(input.original);
    const correctedText = canonicalJson(input.corrected);
    const createdAt = this.clock().toISOString();

    const insert = this.db
      .prepare(
        `INSERT INTO ${CORRECTIONS_TABLE}
           (job_id, user_id, target, field, original_value, corrected_value, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.jobId,
        userId,
        target,
        field,
        originalText,
        correctedText,
        note,
        createdAt,
      );

    return this.getCorrection(Number(insert.lastInsertRowid));
  }

  listRecognitionCorrections(jobId: number): RecognitionCorrection[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${CORRECTIONS_TABLE} WHERE job_id = ? ORDER BY id ASC`,
      )
      .all(jobId) as Row[];
    return rows.map((row) => this.mapCorrection(row));
  }

  private getCorrection(id: number): RecognitionCorrection {
    const row = this.db
      .prepare(`SELECT * FROM ${CORRECTIONS_TABLE} WHERE id = ?`)
      .get(id) as Row | undefined;
    if (row === undefined) {
      throw new AiJobsError(
        'INVALID_CORRECTION',
        `Recognition correction ${id} was not found.`,
      );
    }
    return this.mapCorrection(row);
  }

  private mapCorrection(row: Row): RecognitionCorrection {
    return {
      id: numberOr(row.id, 0),
      jobId: numberOr(row.job_id, 0),
      userId: numberOrNull(row.user_id),
      target: stringOrNull(row.target),
      field: String(row.field ?? 'value'),
      original: safeParseJson(row.original_value),
      corrected: safeParseJson(row.corrected_value),
      note: stringOrNull(row.note),
      createdAt: String(row.created_at ?? ''),
    };
  }
}

/** Convenience factory. */
export function createAiJobsService(
  db: DatabaseSync,
  options: AiJobsServiceOptions = {},
): AiJobsService {
  return new AiJobsService(db, options);
}
