-- 0003 ratings, reviews, reports and user submissions
-- Food quality and tutorial quality are rated independently. Written reviews,
-- cooking-success flags, content reports and the editorial submission
-- workflow all live here.

CREATE TABLE ratings (
  id INTEGER PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  food_rating INTEGER CHECK (food_rating IS NULL OR (food_rating BETWEEN 1 AND 5)),
  tutorial_rating INTEGER CHECK (tutorial_rating IS NULL OR (tutorial_rating BETWEEN 1 AND 5)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (recipe_id, user_id),
  CHECK (food_rating IS NOT NULL OR tutorial_rating IS NOT NULL)
);

CREATE INDEX idx_ratings_recipe_id ON ratings (recipe_id);
CREATE INDEX idx_ratings_user_id ON ratings (user_id);

CREATE TABLE reviews (
  id INTEGER PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  dimension TEXT NOT NULL DEFAULT 'food' CHECK (dimension IN ('food', 'tutorial', 'general')),
  rating INTEGER CHECK (rating IS NULL OR (rating BETWEEN 1 AND 5)),
  title TEXT,
  body TEXT NOT NULL,
  cooking_success INTEGER CHECK (cooking_success IS NULL OR cooking_success IN (0, 1)),
  would_cook_again INTEGER CHECK (would_cook_again IS NULL OR would_cook_again IN (0, 1)),
  photo_url TEXT,
  language TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'fa')),
  status TEXT NOT NULL DEFAULT 'published'
    CHECK (status IN ('pending', 'published', 'hidden', 'removed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_reviews_recipe_id ON reviews (recipe_id);
CREATE INDEX idx_reviews_user_id ON reviews (user_id);
CREATE INDEX idx_reviews_status ON reviews (status);

CREATE TABLE reports (
  id INTEGER PRIMARY KEY,
  reporter_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  target_type TEXT NOT NULL
    CHECK (target_type IN ('recipe', 'review', 'comment', 'submission', 'user', 'collection')),
  target_id INTEGER NOT NULL,
  reason TEXT NOT NULL
    CHECK (reason IN ('wrong_instructions', 'missing_ingredient', 'spam', 'abuse',
                      'copyright', 'safety', 'inaccurate_allergen', 'other')),
  details TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'reviewing', 'resolved', 'dismissed')),
  resolution_note TEXT,
  handled_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at TEXT
);

CREATE INDEX idx_reports_target ON reports (target_type, target_id);
CREATE INDEX idx_reports_status ON reports (status);
CREATE INDEX idx_reports_reporter_id ON reports (reporter_id);

CREATE TABLE submissions (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  recipe_id INTEGER REFERENCES recipes (id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'submitted', 'under_review', 'changes_requested',
                      'approved', 'published', 'rejected', 'archived')),
  assigned_editor_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  editor_notes TEXT,
  ai_assisted INTEGER NOT NULL DEFAULT 0 CHECK (ai_assisted IN (0, 1)),
  ai_review_status TEXT NOT NULL DEFAULT 'none'
    CHECK (ai_review_status IN ('none', 'pending', 'reviewed', 'rejected')),
  submitted_at TEXT,
  reviewed_at TEXT,
  published_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_submissions_user_id ON submissions (user_id);
CREATE INDEX idx_submissions_status ON submissions (status);
CREATE INDEX idx_submissions_recipe_id ON submissions (recipe_id);
CREATE INDEX idx_submissions_assigned_editor_id ON submissions (assigned_editor_id);
