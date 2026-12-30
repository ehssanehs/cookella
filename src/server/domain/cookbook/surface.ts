/**
 * Cookbook surface service: assembles the authenticated cookbook view models
 * (sorted favourites, collections with entries, private notes, cooking
 * history, saved AI recipes) and exposes the owner-scoped mutations used by
 * the route handlers.
 *
 * Every method calls `requireCookbookUser` first, so anonymous callers get a
 * typed `CookbookAuthError` (401) rather than an empty page. Data always comes
 * from `CookbookRepository` filtered by the authenticated user id; the export
 * builder applies a second ownership filter.
 */
import type { LocaleCode } from '../../i18n/locale.ts';
import type {
  Collection,
  CookbookExportPayload,
  CookingHistoryEntry,
  CreateCollectionInput,
  MarkCookedInput,
  NoteRecord,
  SaveAiGeneratedRecipeInput,
  UpdateCollectionInput,
} from '../../repositories/cookbook.repository.ts';
import { CookbookRepository } from '../../repositories/cookbook.repository.ts';
import { requireCookbookUser } from './auth.ts';
import type { RecipeCatalog } from './catalog.ts';
import { EMPTY_RECIPE_CATALOG } from './catalog.ts';
import type {
  CookbookExportDocument,
  ExportedCollectionItem,
  ExportedFavorite,
  ExportedHistoryEntry,
  ExportedNote,
  ExportedRecipe,
  ExportedSavedAiRecipe,
} from './export.ts';
import { buildCookbookExport } from './export.ts';
import {
  DEFAULT_COOKBOOK_SORT,
  parseCookbookSort,
  sortCookbookEntries,
} from './sorting.ts';
import type { CookbookSortOption } from './sorting.ts';

export interface CookbookEntryView {
  recipeId: string;
  addedAt: string;
  position?: number;
  title: string;
  rating: number | null;
  recipe: ExportedRecipe;
}

export interface CookbookCollectionView {
  id: string;
  name: string;
  description: string | null;
  visibility: string;
  createdAt: string;
  updatedAt: string;
  itemCount: number;
  items: CookbookEntryView[];
}

export interface CookbookOverview {
  userId: string;
  locale: LocaleCode;
  sort: CookbookSortOption;
  generatedAt: string;
  favorites: CookbookEntryView[];
  collections: CookbookCollectionView[];
  notes: ExportedNote[];
  cookingHistory: ExportedHistoryEntry[];
  savedAiRecipes: ExportedSavedAiRecipe[];
  totals: CookbookExportDocument['totals'];
}

export interface CookbookReadOptions {
  locale?: LocaleCode;
  sort?: unknown;
  catalog?: RecipeCatalog;
}

function toLocale(value: unknown): LocaleCode {
  return value === 'fa' ? 'fa' : 'en';
}

function favoriteToView(favorite: ExportedFavorite): CookbookEntryView {
  return {
    recipeId: favorite.recipeId,
    addedAt: favorite.addedAt,
    title: favorite.recipe.title,
    rating: favorite.recipe.rating,
    recipe: favorite.recipe,
  };
}

function collectionItemToView(item: ExportedCollectionItem): CookbookEntryView {
  return {
    recipeId: item.recipeId,
    addedAt: item.addedAt,
    position: item.position,
    title: item.recipe.title,
    rating: item.recipe.rating,
    recipe: item.recipe,
  };
}

/** Builds the export document for one authenticated user. */
export function buildUserCookbookDocument(
  repo: CookbookRepository,
  userId: unknown,
  options: { locale?: LocaleCode; catalog?: RecipeCatalog } = {},
): CookbookExportDocument {
  const owner = requireCookbookUser(userId);
  const payload: CookbookExportPayload = repo.assembleExportPayload(owner);
  return buildCookbookExport({
    payload,
    catalog: options.catalog ?? EMPTY_RECIPE_CATALOG,
    locale: toLocale(options.locale),
  });
}

/**
 * Assembles the full cookbook overview for one user. Favourites are sorted by
 * the requested option (`recently_added` by default); collection items keep
 * the user-controlled position order.
 */
export function buildCookbookOverview(
  repo: CookbookRepository,
  userId: unknown,
  options: CookbookReadOptions = {},
): CookbookOverview {
  const owner = requireCookbookUser(userId);
  const locale = toLocale(options.locale);
  const sort = parseCookbookSort(options.sort, DEFAULT_COOKBOOK_SORT);
  const document = buildUserCookbookDocument(repo, owner, {
    locale,
    catalog: options.catalog ?? EMPTY_RECIPE_CATALOG,
  });

  const favorites = sortCookbookEntries(
    document.favorites.map(favoriteToView),
    sort,
  );

  const collections: CookbookCollectionView[] = document.collections.map(
    (collection) => {
      const items = collection.items.map(collectionItemToView);
      return {
        id: collection.id,
        name: collection.name,
        description: collection.description,
        visibility: collection.visibility,
        createdAt: collection.createdAt,
        updatedAt: collection.updatedAt,
        itemCount: items.length,
        items,
      };
    },
  );

  return {
    userId: owner,
    locale,
    sort,
    generatedAt: document.exportedAt,
    favorites,
    collections,
    notes: document.notes,
    cookingHistory: document.cookingHistory,
    savedAiRecipes: document.savedAiRecipes,
    totals: document.totals,
  };
}

/**
 * Convenience facade over `CookbookRepository` that enforces authentication on
 * every call and keeps the catalogue/locale used for read views.
 */
export class CookbookService {
  private readonly repo: CookbookRepository;
  private readonly catalog: RecipeCatalog;

  constructor(repo: CookbookRepository, catalog: RecipeCatalog = EMPTY_RECIPE_CATALOG) {
    this.repo = repo;
    this.catalog = catalog;
  }

  private owner(userId: unknown): string {
    return requireCookbookUser(userId);
  }

  /* ------------------------------- reads -------------------------------- */

  overview(userId: unknown, options: { locale?: LocaleCode; sort?: unknown } = {}): CookbookOverview {
    return buildCookbookOverview(this.repo, this.owner(userId), {
      locale: toLocale(options.locale),
      sort: options.sort ?? DEFAULT_COOKBOOK_SORT,
      catalog: this.catalog,
    });
  }

  favorites(userId: unknown, options: { locale?: LocaleCode; sort?: unknown } = {}): CookbookEntryView[] {
    return this.overview(userId, options).favorites;
  }

  collections(userId: unknown, options: { locale?: LocaleCode } = {}): CookbookCollectionView[] {
    return this.overview(userId, options).collections;
  }

  notes(userId: unknown): NoteRecord[] {
    return this.repo.listNotes(this.owner(userId));
  }

  history(userId: unknown): CookingHistoryEntry[] {
    return this.repo.listCookingHistory(this.owner(userId));
  }

  exportDocument(
    userId: unknown,
    options: { locale?: LocaleCode } = {},
  ): CookbookExportDocument {
    return buildUserCookbookDocument(this.repo, this.owner(userId), {
      locale: toLocale(options.locale),
      catalog: this.catalog,
    });
  }

  /* ------------------------------ mutations ----------------------------- */

  addFavorite(userId: unknown, recipeId: string): void {
    this.repo.addFavorite(this.owner(userId), recipeId);
  }

  removeFavorite(userId: unknown, recipeId: string): boolean {
    return this.repo.removeFavorite(this.owner(userId), recipeId);
  }

  createCollection(userId: unknown, input: CreateCollectionInput): Collection {
    return this.repo.createCollection(this.owner(userId), input);
  }

  updateCollection(userId: unknown, collectionId: string, patch: UpdateCollectionInput): Collection {
    return this.repo.updateCollection(this.owner(userId), collectionId, patch);
  }

  deleteCollection(userId: unknown, collectionId: string): boolean {
    return this.repo.deleteCollection(this.owner(userId), collectionId);
  }

  addRecipeToCollection(
    userId: unknown,
    collectionId: string,
    recipeId: string,
    position?: number,
  ) {
    return this.repo.addRecipeToCollection(
      this.owner(userId),
      collectionId,
      recipeId,
      position,
    );
  }

  removeRecipeFromCollection(userId: unknown, collectionId: string, recipeId: string): boolean {
    return this.repo.removeRecipeFromCollection(
      this.owner(userId),
      collectionId,
      recipeId,
    );
  }

  reorderCollection(userId: unknown, collectionId: string, orderedRecipeIds: readonly string[]) {
    return this.repo.reorderCollection(this.owner(userId), collectionId, orderedRecipeIds);
  }

  setNote(userId: unknown, recipeId: string, body: string): NoteRecord {
    return this.repo.setNote(this.owner(userId), recipeId, body);
  }

  deleteNote(userId: unknown, recipeId: string): boolean {
    return this.repo.deleteNote(this.owner(userId), recipeId);
  }

  markCooked(userId: unknown, recipeId: string, input: MarkCookedInput = {}): CookingHistoryEntry {
    return this.repo.markCooked(this.owner(userId), recipeId, input);
  }

  deleteHistoryEntry(userId: unknown, entryId: string): boolean {
    return this.repo.deleteCookingHistoryEntry(this.owner(userId), entryId);
  }

  saveAiRecipe(userId: unknown, input: SaveAiGeneratedRecipeInput) {
    return this.repo.saveAiGeneratedRecipe(this.owner(userId), input);
  }

  deleteSavedAiRecipe(userId: unknown, savedRecipeId: string): boolean {
    return this.repo.deleteSavedAiRecipe(this.owner(userId), savedRecipeId);
  }
}
