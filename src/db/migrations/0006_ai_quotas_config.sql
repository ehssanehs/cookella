-- 0006 AI jobs, quotas and runtime configuration
-- Every AI capability goes through one provider-agnostic adapter; each call is
-- recorded as a job with usage, cost and retry metadata. Quotas per user or
-- plan and editable key/value configuration complete the operator controls.

CREATE TABLE ai_jobs (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  type TEXT NOT NULL
    CHECK (type IN ('assistant', 'recipe_generation', 'substitution',
                    'meal_plan', 'image_recognition')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'canceled')),
  provider TEXT NOT NULL DEFAULT 'local',
  model TEXT NOT NULL DEFAULT 'local-deterministic',
  locale TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'fa')),
  input TEXT NOT NULL DEFAULT '{}',
  output TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
  tokens_in INTEGER NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out INTEGER NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cost_micros INTEGER NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
  recipe_id INTEGER REFERENCES recipes (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_ai_jobs_user_id ON ai_jobs (user_id);
CREATE INDEX idx_ai_jobs_type ON ai_jobs (type);
CREATE INDEX idx_ai_jobs_status ON ai_jobs (status);
CREATE INDEX idx_ai_jobs_created_at ON ai_jobs (created_at);

CREATE TABLE quotas (
  id INTEGER PRIMARY KEY,
  plan_id INTEGER REFERENCES plans (id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users (id) ON DELETE CASCADE,
  feature TEXT NOT NULL,
  period TEXT NOT NULL DEFAULT 'month' CHECK (period IN ('day', 'month', 'total')),
  limit_value INTEGER CHECK (limit_value IS NULL OR limit_value >= 0),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  period_start TEXT,
  period_end TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (plan_id IS NOT NULL OR user_id IS NOT NULL)
);

CREATE INDEX idx_quotas_plan_id ON quotas (plan_id);
CREATE INDEX idx_quotas_user_id ON quotas (user_id);
CREATE INDEX idx_quotas_feature ON quotas (feature);

CREATE TABLE config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  value_type TEXT NOT NULL DEFAULT 'string'
    CHECK (value_type IN ('string', 'number', 'boolean', 'json')),
  category TEXT NOT NULL DEFAULT 'general',
  description TEXT,
  is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
  updated_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_config_category ON config (category);
