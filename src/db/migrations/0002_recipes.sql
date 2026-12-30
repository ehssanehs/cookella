-- 0002 recipes, translations, ingredients and steps
-- A recipe is the central aggregate: bilingual content, taxonomy links,
-- nutrition, dietary flags, allergens and source attribution live here; its
-- translated variants, structured ingredients and ordered steps hang off it.

CREATE TABLE recipes (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  author_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  country_id INTEGER REFERENCES countries (id) ON DELETE SET NULL,
  region_id INTEGER REFERENCES regions (id) ON DELETE SET NULL,
  category_id INTEGER REFERENCES categories (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'submitted', 'under_review', 'changes_requested',
                      'approved', 'published', 'rejected', 'archived')),
  difficulty TEXT NOT NULL DEFAULT 'easy'
    CHECK (difficulty IN ('easy', 'medium', 'hard')),
  name_en TEXT NOT NULL,
  name_fa TEXT NOT NULL,
  description_en TEXT NOT NULL DEFAULT '',
  description_fa TEXT NOT NULL DEFAULT '',
  cultural_background_en TEXT,
  cultural_background_fa TEXT,
  prep_minutes INTEGER NOT NULL DEFAULT 0 CHECK (prep_minutes >= 0),
  cook_minutes INTEGER NOT NULL DEFAULT 0 CHECK (cook_minutes >= 0),
  total_minutes INTEGER NOT NULL DEFAULT 0 CHECK (total_minutes >= 0),
  servings INTEGER NOT NULL DEFAULT 2 CHECK (servings > 0),
  serving_unit TEXT NOT NULL DEFAULT 'servings',
  nutrition TEXT NOT NULL DEFAULT '{}',
  dietary_flags TEXT NOT NULL DEFAULT '[]',
  allergens TEXT NOT NULL DEFAULT '[]',
  image_url TEXT,
  source_url TEXT,
  source_attribution TEXT,
  is_premium INTEGER NOT NULL DEFAULT 0 CHECK (is_premium IN (0, 1)),
  is_featured INTEGER NOT NULL DEFAULT 0 CHECK (is_featured IN (0, 1)),
  is_seasonal INTEGER NOT NULL DEFAULT 0 CHECK (is_seasonal IN (0, 1)),
  season TEXT,
  popularity_score REAL NOT NULL DEFAULT 0,
  food_rating_avg REAL NOT NULL DEFAULT 0 CHECK (food_rating_avg >= 0 AND food_rating_avg <= 5),
  food_rating_count INTEGER NOT NULL DEFAULT 0 CHECK (food_rating_count >= 0),
  tutorial_rating_avg REAL NOT NULL DEFAULT 0 CHECK (tutorial_rating_avg >= 0 AND tutorial_rating_avg <= 5),
  tutorial_rating_count INTEGER NOT NULL DEFAULT 0 CHECK (tutorial_rating_count >= 0),
  published_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT
);

CREATE INDEX idx_recipes_status ON recipes (status);
CREATE INDEX idx_recipes_country_id ON recipes (country_id);
CREATE INDEX idx_recipes_region_id ON recipes (region_id);
CREATE INDEX idx_recipes_category_id ON recipes (category_id);
CREATE INDEX idx_recipes_author_id ON recipes (author_id);
CREATE INDEX idx_recipes_difficulty ON recipes (difficulty);
CREATE INDEX idx_recipes_is_premium ON recipes (is_premium);
CREATE INDEX idx_recipes_popularity ON recipes (popularity_score DESC);
CREATE INDEX idx_recipes_total_minutes ON recipes (total_minutes);

CREATE TABLE recipe_translations (
  id INTEGER PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  locale TEXT NOT NULL CHECK (locale IN ('en', 'fa')),
  name TEXT NOT NULL,
  summary TEXT,
  description TEXT NOT NULL DEFAULT '',
  cultural_background TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'in_review', 'approved', 'rejected')),
  translated_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  reviewed_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (recipe_id, locale)
);

CREATE INDEX idx_recipe_translations_status ON recipe_translations (status);

CREATE TABLE ingredients (
  id INTEGER PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position > 0),
  name_en TEXT NOT NULL,
  name_fa TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  unit TEXT NOT NULL DEFAULT 'g',
  density_g_per_ml REAL CHECK (density_g_per_ml IS NULL OR density_g_per_ml > 0),
  category TEXT NOT NULL DEFAULT 'other',
  notes_en TEXT,
  notes_fa TEXT,
  is_optional INTEGER NOT NULL DEFAULT 0 CHECK (is_optional IN (0, 1)),
  allergens TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (recipe_id, position)
);

CREATE INDEX idx_ingredients_recipe_id ON ingredients (recipe_id);
CREATE INDEX idx_ingredients_name_en ON ingredients (name_en);
CREATE INDEX idx_ingredients_category ON ingredients (category);

CREATE TABLE steps (
  id INTEGER PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position > 0),
  instruction_en TEXT NOT NULL,
  instruction_fa TEXT NOT NULL,
  duration_minutes INTEGER CHECK (duration_minutes IS NULL OR duration_minutes >= 0),
  tip_en TEXT,
  tip_fa TEXT,
  safety_note_en TEXT,
  safety_note_fa TEXT,
  image_url TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (recipe_id, position)
);

CREATE INDEX idx_steps_recipe_id ON steps (recipe_id);

CREATE TABLE recipe_tags (
  recipe_id INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
  PRIMARY KEY (recipe_id, tag_id)
);

CREATE INDEX idx_recipe_tags_tag_id ON recipe_tags (tag_id);
