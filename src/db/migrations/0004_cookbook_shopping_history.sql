-- 0004 personal cookbook, shopping lists and cooking history
-- Favourites, custom collections, private notes, mark-cooked history and
-- aggregated shopping lists (manual, per-recipe, combined or meal-plan based).

CREATE TABLE favorites (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  recipe_id INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, recipe_id)
);

CREATE INDEX idx_favorites_recipe_id ON favorites (recipe_id);

CREATE TABLE collections (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (user_id, slug)
);

CREATE INDEX idx_collections_user_id ON collections (user_id);

CREATE TABLE collection_items (
  collection_id INTEGER NOT NULL REFERENCES collections (id) ON DELETE CASCADE,
  recipe_id INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (collection_id, recipe_id)
);

CREATE INDEX idx_collection_items_recipe_id ON collection_items (recipe_id);

CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  recipe_id INTEGER REFERENCES recipes (id) ON DELETE CASCADE,
  title TEXT,
  body TEXT NOT NULL,
  is_private INTEGER NOT NULL DEFAULT 1 CHECK (is_private IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_notes_user_id ON notes (user_id);
CREATE INDEX idx_notes_recipe_id ON notes (recipe_id);

CREATE TABLE cooking_history (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  recipe_id INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  cooked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  servings INTEGER CHECK (servings IS NULL OR servings > 0),
  duration_minutes INTEGER CHECK (duration_minutes IS NULL OR duration_minutes >= 0),
  completed INTEGER NOT NULL DEFAULT 1 CHECK (completed IN (0, 1)),
  personal_rating INTEGER CHECK (personal_rating IS NULL OR (personal_rating BETWEEN 1 AND 5)),
  personal_notes TEXT,
  photo_url TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_cooking_history_user_id ON cooking_history (user_id);
CREATE INDEX idx_cooking_history_recipe_id ON cooking_history (recipe_id);
CREATE INDEX idx_cooking_history_cooked_at ON cooking_history (cooked_at);

CREATE TABLE shopping_lists (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'manual'
    CHECK (source_type IN ('manual', 'recipe', 'recipes', 'meal_plan')),
  source_recipe_ids TEXT NOT NULL DEFAULT '[]',
  servings_multiplier REAL NOT NULL DEFAULT 1 CHECK (servings_multiplier > 0),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'completed', 'archived')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_shopping_lists_user_id ON shopping_lists (user_id);
CREATE INDEX idx_shopping_lists_status ON shopping_lists (status);

CREATE TABLE shopping_list_items (
  id INTEGER PRIMARY KEY,
  list_id INTEGER NOT NULL REFERENCES shopping_lists (id) ON DELETE CASCADE,
  ingredient_id INTEGER REFERENCES ingredients (id) ON DELETE SET NULL,
  recipe_id INTEGER REFERENCES recipes (id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  unit TEXT NOT NULL DEFAULT 'g',
  category TEXT NOT NULL DEFAULT 'other',
  is_purchased INTEGER NOT NULL DEFAULT 0 CHECK (is_purchased IN (0, 1)),
  purchased_at TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_shopping_list_items_list_id ON shopping_list_items (list_id);
CREATE INDEX idx_shopping_list_items_category ON shopping_list_items (category);
