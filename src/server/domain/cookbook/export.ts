/**
 * Cookbook export builder: turns the repository export payload into a
 * structured, user-scoped document and renders it as JSON or Markdown.
 *
 * Ownership is enforced twice. The repository already queries only the
 * requesting user's rows; this builder additionally drops any favourite,
 * collection, note, history entry or saved AI recipe whose `userId` does not
 * equal the requested owner. A foreign private note can therefore never leak
 * into an export even if a caller hands in an over-broad payload.
 *
 * Rendering is pure and deterministic: the same payload, catalogue and
 * timestamp always produce byte-identical JSON and Markdown.
 */
import type { LocaleCode } from '../../i18n/locale.ts';
import type {
  CookbookExportPayload,
  ExportedCollection,
  FavoriteRecord,
  NoteRecord,
  CookingHistoryEntry,
  SavedAiRecipe,
} from '../../repositories/cookbook.repository.ts';
import { requireCookbookUser } from './auth.ts';
import type { RecipeCatalog, RecipeSummary } from './catalog.ts';
import { EMPTY_RECIPE_CATALOG } from './catalog.ts';
import { getCookbookStrings } from './strings.ts';

export const EXPORT_FORMATS = ['json', 'markdown'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export function isExportFormat(value: unknown): value is ExportFormat {
  return value === 'json' || value === 'markdown';
}

/** Normalises `md`/`md` aliases and rejects unsupported formats. */
export function parseExportFormat(value: unknown): ExportFormat | null {
  if (isExportFormat(value)) return value;
  if (value === 'md' || value === 'markdown') return 'markdown';
  if (value === 'json') return 'json';
  return null;
}

/** Recipe content embedded in an export, always keyed by the stored id. */
export interface ExportedRecipe {
  recipeId: string;
  /** False when the catalogue has no entry for this id (id-only fallback). */
  resolved: boolean;
  title: string;
  slug: string | null;
  description: string | null;
  category: string | null;
  country: string | null;
  difficulty: string | null;
  totalTimeMinutes: number | null;
  servings: number | null;
  rating: number | null;
  ingredients: string[];
  steps: string[];
}

export interface ExportedFavorite {
  recipeId: string;
  addedAt: string;
  recipe: ExportedRecipe;
}

export interface ExportedCollectionItem {
  recipeId: string;
  position: number;
  addedAt: string;
  recipe: ExportedRecipe;
}

export interface ExportedCollectionDetail {
  id: string;
  name: string;
  description: string | null;
  visibility: string;
  createdAt: string;
  updatedAt: string;
  items: ExportedCollectionItem[];
}

export interface ExportedNote {
  recipeId: string;
  recipeTitle: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface ExportedHistoryEntry {
  id: string;
  recipeId: string;
  recipeTitle: string;
  cookedAt: string;
  personalRating: number | null;
  servings: number | null;
  notes: string | null;
}

export interface ExportedSavedAiRecipe {
  id: string;
  generationJobId: string;
  recipeId: string | null;
  title: string;
  locale: string | null;
  aiGenerated: true;
  createdAt: string;
  snapshot: unknown;
}

export interface CookbookExportDocument {
  schemaVersion: 1;
  exportedAt: string;
  userId: string;
  locale: LocaleCode;
  favorites: ExportedFavorite[];
  collections: ExportedCollectionDetail[];
  notes: ExportedNote[];
  cookingHistory: ExportedHistoryEntry[];
  savedAiRecipes: ExportedSavedAiRecipe[];
  totals: {
    favorites: number;
    collections: number;
    collectionItems: number;
    uniqueRecipes: number;
    notes: number;
    cookingHistory: number;
    savedAiRecipes: number;
  };
}

export interface BuildCookbookExportInput {
  payload: CookbookExportPayload;
  catalog?: RecipeCatalog;
  locale?: LocaleCode;
  /** Explicit export timestamp; defaults to `payload.exportedAt`. */
  exportedAt?: string;
}

function resolveRecipe(
  recipeId: string,
  catalog: RecipeCatalog,
  locale: LocaleCode,
): ExportedRecipe {
  const summary: RecipeSummary | null = catalog.getRecipe(recipeId, locale);
  if (summary === null) {
    return {
      recipeId,
      resolved: false,
      title: `Recipe ${recipeId}`,
      slug: null,
      description: null,
      category: null,
      country: null,
      difficulty: null,
      totalTimeMinutes: null,
      servings: null,
      rating: null,
      ingredients: [],
      steps: [],
    };
  }
  return {
    recipeId,
    resolved: true,
    title: summary.title.trim() === '' ? `Recipe ${recipeId}` : summary.title,
    slug: summary.slug,
    description: summary.description,
    category: summary.category,
    country: summary.country,
    difficulty: summary.difficulty,
    totalTimeMinutes: summary.totalTimeMinutes,
    servings: summary.servings,
    rating: summary.rating,
    ingredients: [...summary.ingredients],
    steps: [...summary.steps],
  };
}

/**
 * Builds the user-scoped export document. Foreign rows are dropped; the
 * requesting user's private notes are always included.
 */
export function buildCookbookExport(
  input: BuildCookbookExportInput,
): CookbookExportDocument {
  if (input === null || typeof input !== 'object' || input.payload === null) {
    throw new TypeError('buildCookbookExport input must be an object.');
  }
  const { payload } = input;
  const userId = requireCookbookUser(payload.userId);
  const locale: LocaleCode = input.locale === 'fa' ? 'fa' : 'en';
  const catalog = input.catalog ?? EMPTY_RECIPE_CATALOG;
  const exportedAt =
    typeof input.exportedAt === 'string' && input.exportedAt.trim() !== ''
      ? input.exportedAt
      : payload.exportedAt;

  const owns = (record: { userId?: unknown } | null | undefined): boolean =>
    record !== null &&
    record !== undefined &&
    typeof record === 'object' &&
    record.userId === userId;

  const recipeCache = new Map<string, ExportedRecipe>();
  const recipeFor = (recipeId: string): ExportedRecipe => {
    const cached = recipeCache.get(recipeId);
    if (cached !== undefined) return cached;
    const resolved = resolveRecipe(recipeId, catalog, locale);
    recipeCache.set(recipeId, resolved);
    return resolved;
  };

  const favorites: ExportedFavorite[] = (payload.favorites ?? [])
    .filter((record: FavoriteRecord) => owns(record))
    .map((record) => ({
      recipeId: record.recipeId,
      addedAt: record.createdAt,
      recipe: recipeFor(record.recipeId),
    }));

  const collections: ExportedCollectionDetail[] = (payload.collections ?? [])
    .filter((collection: ExportedCollection) => owns(collection))
    .map((collection) => ({
      id: collection.id,
      name: collection.name,
      description: collection.description,
      visibility: collection.visibility,
      createdAt: collection.createdAt,
      updatedAt: collection.updatedAt,
      items: (collection.items ?? []).map((item) => ({
        recipeId: item.recipeId,
        position: item.position,
        addedAt: item.addedAt,
        recipe: recipeFor(item.recipeId),
      })),
    }));

  const notes: ExportedNote[] = (payload.notes ?? [])
    .filter((note: NoteRecord) => owns(note))
    .map((note) => ({
      recipeId: note.recipeId,
      recipeTitle: recipeFor(note.recipeId).title,
      body: note.body,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    }));

  const cookingHistory: ExportedHistoryEntry[] = (payload.cookingHistory ?? [])
    .filter((entry: CookingHistoryEntry) => owns(entry))
    .map((entry) => ({
      id: entry.id,
      recipeId: entry.recipeId,
      recipeTitle: recipeFor(entry.recipeId).title,
      cookedAt: entry.cookedAt,
      personalRating: entry.personalRating,
      servings: entry.servings,
      notes: entry.notes,
    }));

  const savedAiRecipes: ExportedSavedAiRecipe[] = (payload.savedAiRecipes ?? [])
    .filter((recipe: SavedAiRecipe) => owns(recipe))
    .map((recipe) => ({
      id: recipe.id,
      generationJobId: recipe.generationJobId,
      recipeId: recipe.recipeId,
      title: recipe.title,
      locale: recipe.locale,
      aiGenerated: true as const,
      createdAt: recipe.createdAt,
      snapshot: recipe.snapshot,
    }));

  const uniqueRecipeIds = new Set<string>();
  for (const favorite of favorites) uniqueRecipeIds.add(favorite.recipeId);
  for (const collection of collections) {
    for (const item of collection.items) uniqueRecipeIds.add(item.recipeId);
  }
  const collectionItems = collections.reduce(
    (total, collection) => total + collection.items.length,
    0,
  );

  return {
    schemaVersion: 1,
    exportedAt,
    userId,
    locale,
    favorites,
    collections,
    notes,
    cookingHistory,
    savedAiRecipes,
    totals: {
      favorites: favorites.length,
      collections: collections.length,
      collectionItems,
      uniqueRecipes: uniqueRecipeIds.size,
      notes: notes.length,
      cookingHistory: cookingHistory.length,
      savedAiRecipes: savedAiRecipes.length,
    },
  };
}

/** Renders a document as pretty-printed, valid JSON. */
export function renderCookbookExportJson(doc: CookbookExportDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function inline(value: string | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function formatRating(value: number | null, unrated: string): string {
  if (value === null || !Number.isFinite(value)) return unrated;
  return `${Math.round(value * 10) / 10}/5`;
}

function renderRecipeInline(recipe: ExportedRecipe, strings: ReturnType<typeof getCookbookStrings>): string {
  const parts: string[] = [];
  const category = inline(recipe.category);
  if (category !== '') parts.push(`${strings.category}: ${category}`);
  if (recipe.totalTimeMinutes !== null) {
    parts.push(`${strings.totalTime}: ${recipe.totalTimeMinutes} ${strings.minutes}`);
  }
  parts.push(`${strings.rating}: ${formatRating(recipe.rating, strings.unrated)}`);
  return parts.join(' · ');
}

/**
 * Renders a document as Markdown. Every favourited recipe and every
 * collection item appears with its title and id; private notes belonging to
 * the owner are listed under "Private notes".
 */
export function renderCookbookExportMarkdown(doc: CookbookExportDocument): string {
  const strings = getCookbookStrings(doc.locale);
  const lines: string[] = [];

  lines.push(`# ${strings.exportTitle}`);
  lines.push('');
  lines.push(`- ${strings.ownerLabel}: \`${inline(doc.userId)}\``);
  lines.push(`- ${strings.exportedAt}: ${inline(doc.exportedAt)}`);
  lines.push(`- ${strings.totals}: ${doc.totals.favorites} ${strings.favorites}, ${doc.totals.collections} ${strings.collections}, ${doc.totals.notes} ${strings.notes}, ${doc.totals.cookingHistory} ${strings.cookingHistory}, ${doc.totals.savedAiRecipes} ${strings.savedAiRecipes}`);
  lines.push('');

  lines.push(`## ${strings.favorites}`);
  lines.push('');
  if (doc.favorites.length === 0) {
    lines.push(strings.noFavorites);
  } else {
    doc.favorites.forEach((favorite, index) => {
      lines.push(`${index + 1}. **${inline(favorite.recipe.title)}** (\`${inline(favorite.recipeId)}\`)`);
      const details = renderRecipeInline(favorite.recipe, strings);
      if (details !== '') lines.push(`   - ${details}`);
      lines.push(`   - ${strings.addedOn}: ${inline(favorite.addedAt)}`);
      const description = inline(favorite.recipe.description);
      if (description !== '') lines.push(`   - ${description}`);
    });
  }
  lines.push('');

  lines.push(`## ${strings.collections}`);
  lines.push('');
  if (doc.collections.length === 0) {
    lines.push(strings.noCollections);
    lines.push('');
  } else {
    for (const collection of doc.collections) {
      lines.push(`### ${inline(collection.name)}`);
      lines.push('');
      const description = inline(collection.description);
      if (description !== '') lines.push(description);
      if (description !== '') lines.push('');
      if (collection.items.length === 0) {
        lines.push(`_${strings.items}: 0_`);
      } else {
        collection.items.forEach((item, index) => {
          lines.push(`${index + 1}. **${inline(item.recipe.title)}** (\`${inline(item.recipeId)}\`)`);
          const details = renderRecipeInline(item.recipe, strings);
          if (details !== '') lines.push(`   - ${details}`);
          lines.push(`   - ${strings.addedOn}: ${inline(item.addedAt)}`);
        });
      }
      lines.push('');
    }
  }

  lines.push(`## ${strings.privateNotes}`);
  lines.push('');
  if (doc.notes.length === 0) {
    lines.push(strings.noNotes);
  } else {
    for (const note of doc.notes) {
      lines.push(`### ${inline(note.recipeTitle)} (\`${inline(note.recipeId)}\`)`);
      lines.push('');
      for (const bodyLine of String(note.body).split(/\r?\n/)) {
        lines.push(`> ${bodyLine}`);
      }
      lines.push('');
      lines.push(`_${strings.addedOn}: ${inline(note.updatedAt)}_`);
      lines.push('');
    }
  }
  lines.push('');

  lines.push(`## ${strings.cookingHistory}`);
  lines.push('');
  if (doc.cookingHistory.length === 0) {
    lines.push(strings.noHistory);
  } else {
    for (const entry of doc.cookingHistory) {
      const rating =
        entry.personalRating === null
          ? strings.unrated
          : `${entry.personalRating}/5`;
      const bits = [`${strings.cookedOn}: ${inline(entry.cookedAt)}`, `${strings.personalRating}: ${rating}`];
      if (entry.servings !== null) bits.push(`${strings.servings}: ${entry.servings}`);
      lines.push(`- **${inline(entry.recipeTitle)}** (\`${inline(entry.recipeId)}\`) — ${bits.join(' · ')}`);
      const note = inline(entry.notes);
      if (note !== '') lines.push(`  - ${note}`);
    }
  }
  lines.push('');

  lines.push(`## ${strings.savedAiRecipes}`);
  lines.push('');
  if (doc.savedAiRecipes.length === 0) {
    lines.push(strings.noSavedAiRecipes);
  } else {
    for (const recipe of doc.savedAiRecipes) {
      lines.push(`- **${inline(recipe.title)}** (${strings.recipeId}: \`${inline(recipe.id)}\`, ${strings.aiGeneratedNotice})`);
      if (recipe.recipeId !== null) {
        lines.push(`  - ${strings.recipeId}: \`${inline(recipe.recipeId)}\``);
      }
    }
  }
  lines.push('');

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

/** Renders either export format for one built document. */
export function renderCookbookExport(
  doc: CookbookExportDocument,
  format: ExportFormat,
): string {
  return format === 'markdown'
    ? renderCookbookExportMarkdown(doc)
    : renderCookbookExportJson(doc);
}

/** File extension for a format. */
export function exportFileExtension(format: ExportFormat): string {
  return format === 'markdown' ? 'md' : 'json';
}

/** MIME type for a format. */
export function exportContentType(format: ExportFormat): string {
  return format === 'markdown'
    ? 'text/markdown; charset=utf-8'
    : 'application/json; charset=utf-8';
}
