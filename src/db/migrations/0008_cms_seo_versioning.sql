-- 0008 homepage modules, SEO metadata, version history, corrections and
-- food-safety content. These tables back the CMS: configurable homepage
-- sections, per-locale search/social metadata, immutable recipe snapshots,
-- the reader-facing correction mechanism and editorial safety guidance.

CREATE TABLE homepage_modules (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL
    CHECK (kind IN ('hero', 'featured_cuisines', 'trending', 'new', 'seasonal',
                    'collections', 'search_prompt', 'custom')),
  title_en TEXT NOT NULL,
  title_fa TEXT NOT NULL,
  subtitle_en TEXT,
  subtitle_fa TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  config TEXT NOT NULL DEFAULT '{}',
  starts_at TEXT,
  ends_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_homepage_modules_position ON homepage_modules (position);
CREATE INDEX idx_homepage_modules_is_active ON homepage_modules (is_active);

CREATE TABLE seo_metadata (
  id INTEGER PRIMARY KEY,
  entity_type TEXT NOT NULL
    CHECK (entity_type IN ('recipe', 'country', 'region', 'category', 'collection',
                           'homepage', 'static', 'tag')),
  entity_id INTEGER NOT NULL DEFAULT 0,
  locale TEXT NOT NULL CHECK (locale IN ('en', 'fa')),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  canonical_path TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',
  og_title TEXT,
  og_description TEXT,
  og_image TEXT,
  noindex INTEGER NOT NULL DEFAULT 0 CHECK (noindex IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (entity_type, entity_id, locale)
);

CREATE INDEX idx_seo_metadata_locale ON seo_metadata (locale);

CREATE TABLE versions (
  id INTEGER PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  snapshot TEXT NOT NULL,
  change_summary TEXT,
  created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (recipe_id, version_number)
);

CREATE INDEX idx_versions_recipe_id ON versions (recipe_id);

CREATE TABLE corrections (
  id INTEGER PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  submitted_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  field TEXT NOT NULL,
  description TEXT NOT NULL,
  proposed_value TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'accepted', 'rejected', 'duplicate')),
  handled_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  resolution_note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at TEXT
);

CREATE INDEX idx_corrections_recipe_id ON corrections (recipe_id);
CREATE INDEX idx_corrections_status ON corrections (status);

CREATE TABLE food_safety_content (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL DEFAULT 'general'
    CHECK (category IN ('general', 'allergen', 'storage', 'temperature',
                        'hygiene', 'equipment')),
  severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'danger')),
  title_en TEXT NOT NULL,
  title_fa TEXT NOT NULL,
  body_en TEXT NOT NULL,
  body_fa TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_food_safety_content_category ON food_safety_content (category);
