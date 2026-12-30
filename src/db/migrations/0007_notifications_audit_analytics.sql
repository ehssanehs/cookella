-- 0007 notifications, outbox, audit trail and analytics events
-- In-app notifications and the transactional outbox cover account
-- verification, password recovery, subscription events, submission status and
-- moderation outcomes. Every privileged action is recorded in audit_log and
-- product insights are derived from analytics_events.

CREATE TABLE notifications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type TEXT NOT NULL
    CHECK (type IN ('account_verification', 'password_recovery', 'subscription',
                    'submission_status', 'moderation_outcome', 'comment',
                    'follow', 'system', 'digest')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  channel TEXT NOT NULL DEFAULT 'in_app' CHECK (channel IN ('in_app', 'email')),
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_notifications_user_id ON notifications (user_id);
CREATE INDEX idx_notifications_read_at ON notifications (read_at);
CREATE INDEX idx_notifications_type ON notifications (type);

CREATE TABLE outbox (
  id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email', 'in_app', 'webhook')),
  recipient TEXT NOT NULL,
  template TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'canceled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  scheduled_at TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_outbox_status ON outbox (status);
CREATE INDEX idx_outbox_recipient ON outbox (recipient);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  actor_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  before_state TEXT,
  after_state TEXT,
  ip_address TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_audit_log_actor_id ON audit_log (actor_id);
CREATE INDEX idx_audit_log_entity ON audit_log (entity_type, entity_id);
CREATE INDEX idx_audit_log_created_at ON audit_log (created_at);

CREATE TABLE analytics_events (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  session_id TEXT,
  name TEXT NOT NULL
    CHECK (name IN ('page_view', 'recipe_view', 'search', 'filter_used',
                    'cook_started', 'cook_completed', 'registration', 'login',
                    'subscription_started', 'subscription_canceled',
                    'submission_created', 'ai_job_created', 'shopping_list_created',
                    'favorite_added', 'review_created')),
  properties TEXT NOT NULL DEFAULT '{}',
  locale TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'fa')),
  country_code TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_analytics_events_name ON analytics_events (name);
CREATE INDEX idx_analytics_events_user_id ON analytics_events (user_id);
CREATE INDEX idx_analytics_events_created_at ON analytics_events (created_at);
