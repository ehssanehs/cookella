# Cookella — Discovery and Search (End-User Guide)

> **Update (commit `2dc55c0` on `orchestrator/run-3qj038s6`):** the delivery blockers described in this guide are fixed — `npm test` 718/718, `npx tsc --noEmit` 0 errors, `npm run build` runs the PWA step and `next build`, and a smoke run returns 200 for `/en`, `/fa`, `/en/countries`, `/fa/categories`, `/en/search`, `/en/recipes/ghormeh-sabzi`, `/robots.txt`, `/sitemap.xml` with `<html lang="fa" dir="rtl">`. Where a section below still calls a P0 gap open, read it as the finding that has since been closed; the full list and the remaining gaps are in `00-qa-code-review.md` → *Resolution status*.


How a visitor finds food on Cookella: browsing by country, region and category, and
searching with filters. Written for a non-technical reader who will use the site in a
browser; command and URL examples are given so the same steps can be tested by hand.

Inspected tree: `orchestrator/run-3qj038s6` (PR #1), HEAD `c17b04e`. All repository
paths below are relative to the repo root. Requirement references (`PRD §x`) point to
`docs/COOKELLA-PRODUCT-REQUIREMENTS.md`.

---

## 1. Who this guide is for

- Visitors who want to browse or search the recipe catalogue.
- Support staff walking a visitor through discovery.
- Developers/trainers who need a precise description of what each control does, so they
  can verify behaviour against the code.

You do not need an account for anything in this guide: every discovery page and the
search page are public.

## 2. Prerequisites

| Need | Detail |
| --- | --- |
| A running app | `npm install`, `npm run seed`, `npm run dev`, then open `http://localhost:3000`. See the README. |
| Seeded data | Countries, regions, categories and 26 published recipes are created by `npm run seed`. Without them, lists are empty (not errors). |
| Nothing else | No login, no API key, no external service. |
| Site base URL | Examples use `http://localhost:3000`; replace with your domain. |

> **Current status (read before testing).** The data layer and the page code for
> discovery and search are complete and tested, but **the app does not build or serve
> web pages in this delivery**: there is no root layout (`src/app/layout.tsx`), so
> `npx next build` fails with "doesn't have a root layout" for every page, and
> `npx tsc --noEmit` reports 270 errors. The URLs in this guide are the intended routes;
> today they are produced by the App Router page files and exercised by tests, not by a
> running UI. There is also **no `/[locale]` homepage page** and no `sitemap`/`robots`
> route. See §11 for the exact state.

---

## 3. Locales, direction and how the site picks one

Cookella has exactly two locales, both in the URL:

| Locale | Prefix | Direction | Numbers/dates | Applies to |
| --- | --- | --- | --- | --- |
| English | `/en` | `ltr` | Latin digits, Gregorian | `/en/...` |
| Persian | `/fa` | `rtl` | Persian digits, Persian calendar | `/fa/...` |

- Every public route starts with the locale: `http://localhost:3000/en/search`,
  `http://localhost:3000/fa/search`. There is no un-prefixed public route.
- The bare root `/` does not show content. It reads the `cookella_locale` cookie, then
  the browser's `Accept-Language` header, and redirects to `/en` or `/fa`
  (`src/app/page.tsx`, `src/server/i18n/negotiation.ts`). If nothing matches, it goes to
  English.
- **Language switching inside the app**: the search page has a language row at the top
  with an `English` and a `فارسی` link; both keep the identical query string, so
  `?q=rice&category=sides` stays valid after switching. Other discovery pages do not
  have a switch control — edit `/fa/...` to `/en/...` (or back) in the address bar.
- An unknown locale prefix (for example `/de/countries`) is **not** a 404: the page
  resolves the locale to English but the URL still says `/de`. Use `/en` and `/fa`.
- Persian pages render right-to-left. Each page wrapper sets `lang` and `dir` on its own
  container, and all spacing uses CSS logical properties (start/end, not left/right), so
  layout mirrors correctly.
- **Nothing writes the locale cookie today.** The root redirect reads it, but no page in
  this delivery sets it; treat language as "whatever the URL says".
- Locale changes presentation only. Slugs, query parameters and recipe identifiers are
  the same in both languages; the locale selects which name/description column is read
  and which dictionary supplies labels.

---

## 4. Navigating the discovery pages

Every discovery page (countries, regions, categories, search) renders the same header
navigation (`src/components/discovery/DiscoveryShell.tsx`):

```
Countries   Regions   Categories   Search
```

| Control | Goes to | What it is |
| --- | --- | --- |
| Countries | `/{locale}/countries` | Country index |
| Regions | `/{locale}/regions` | Region index |
| Categories | `/{locale}/categories` | Food-category index |
| Search | `/{locale}/search` | Search page with all filters |

Notes:
- There is **no Home link** in this navigation, because there is no `/{locale}` homepage
  page. Each page also has a "Back to all …" link at the top of detail pages.
- The skip link at the top of the wrapper jumps to the main content for keyboard users.
- The navigation links always stay inside the locale you are on.

### 4.1 Homepage / discovery modules (designed, not rendered)

Admin-configurable discovery modules exist in the data layer and are assembled by
`assembleHomepage` (`src/server/domain/homepage/assembly.ts`), but **no page renders
them yet**. What is configured, for whoever wires the homepage later:

- Modules live in `homepage_modules` with a `kind` of
  `hero | featured_cuisines | trending | new | seasonal | collections | search_prompt | custom`,
  bilingual title/subtitle, `position`, `is_active`, optional `starts_at`/`ends_at`
  window, and a `config` JSON.
- Only active modules inside their time window are returned, ordered by `position`.
- Per kind, the default selection is:

| Kind | Default items | Limit | Order |
| --- | --- | --- | --- |
| `hero` | published recipes flagged `is_featured` | 4 | `popularity_score DESC`, `food_rating_avg DESC` |
| `featured_cuisines` | active countries, each with published-recipe count | 6 | repository default |
| `trending` | published recipes | 6 | `popularity_score DESC`, `food_rating_avg DESC` |
| `new` | published recipes | 6 | `published_at DESC` |
| `seasonal` | published recipes flagged `is_seasonal` | 6 | `published_at DESC`, then `popularity_score DESC` |
| `collections` | public collections | 6 | repository default |
| `search_prompt` / `custom` | none (text-only modules) | — | — |

- An editor can pin specific recipes/countries/categories/collections per module in
  `homepage_module_items`; a module with pins returns those in their pinned order
  (`source: 'override'`) instead of the default selection (`source: 'default'`). An
  empty module reports `source: 'empty'`.
- Ranking helpers used for the shelf scoring live in
  `src/server/domain/discovery/ranking.ts` with these weights: popular = `views×1 +
  cooks×3 + decayedRating×20`; trending uses the same idea with `cooks×4`, `rating×25`
  and a 30-day recency half-life; ratings are Bayesian-decayed (prior mean 3.5, prior
  weight 5) so one 5-star vote does not top the list. These helpers are pure and tested,
  but the current homepage assembly orders by the SQL clauses above rather than by those
  scores.
- `hero`, `seasonal` and `featured_cuisines` are the only shelf types that are not plain
  "top N published recipes".

Use this section if you are adding the homepage; a visitor cannot reach it today.

---

## 5. Country pages

### 5.1 Country index — `/{locale}/countries`

`http://localhost:3000/en/countries` · `http://localhost:3000/fa/countries`

| Element | Behaviour |
| --- | --- |
| Page title / subtitle | Localized from the dictionary (`Explore countries`, …). |
| Country cards | One per active country: flag emoji (when set), localized name, native name, published-recipe count, region count, and a "View country" link. |
| Total line | "`{count}` countries" — the number of countries on the index, not a recipe total. |
| Empty state | "No countries are listed yet. Please check back soon." — shown when nothing is active/seeded. |
| Pagination | `?page=` and `?pageSize=`. Taxonomy page size defaults to 20, maximum 100. Page links drop `pageSize` when you navigate, so re-enter it if you need it. |

### 5.2 Country detail — `/{locale}/countries/{slug}`

`http://localhost:3000/en/countries/iran` · `http://localhost:3000/fa/countries/iran`

Sections, top to bottom:

1. **Header** — flag + localized country name as the title, native name as subtitle, and
   a link back to the country index.
2. **Cultural background** — the localized country description, shown only when the
   record has one.
3. **Regions in this country** — chips linking to `/{locale}/regions/{slug}`; empty state
   "No regions have been added for this country yet."
4. **Other countries** — up to 6 related countries for internal linking.
5. **Recipes from this country** — recipe cards, 12 per page by default; `?page=` and
   `?pageSize=` (recipe list: default 12, max 100). Empty state "No recipes have been
   published for this country yet."
6. A "Back to all countries" link.

Each recipe card (`src/components/discovery/RecipeCard.tsx`) shows the localized name,
description, origin (region, country), total minutes, servings, difficulty, the food
rating when at least one rating exists, and a free/premium marker; it links to
`/{locale}/recipes/{slug}`.

**Unknown or inactive slug** → the page calls `notFound()` and the visitor gets a 404.
Slugs are lowercase, hyphen-separated ASCII (`iran`, `main-courses`).

---

## 6. Region pages

### 6.1 Region index — `/{locale}/regions`

`http://localhost:3000/en/regions`

Same shape as the country index: localized region cards with name, description, the
country they belong to, published-recipe count, and a "View region" link. Paginated with
`?page=` / `?pageSize=` (taxonomy default 20, max 100). Empty state "No regions are
listed yet. Please check back soon."

### 6.2 Region detail — `/{locale}/regions/{slug}`

`http://localhost:3000/en/regions/gilan`

Sections: header (region name + description), back link, the country it belongs to,
cultural background when present, "Related regions" (other active regions of the same
country), related countries, and the paginated recipe list for that region.

- A region slug can exist in more than one country. If a link opens the wrong one, add
  `?country={countrySlug}` (for example `/en/regions/gilan?country=iran`) to disambiguate.
- Pagination uses `?page=` / `?pageSize=`; `?country=` is not carried by the page links, so
  re-add it after changing page if you needed it.
- Unknown/inactive slug → 404. Valid region with no published recipes → a page with the
  localized empty state, not an error.

---

## 7. Category pages

### 7.1 Category index — `/{locale}/categories`

`http://localhost:3000/en/categories`

Category cards show the localized name, description, icon (when set), published-recipe
count, subcategory count, and a "View category" link. Paginated with `?page=` /
`?pageSize=` (taxonomy default 20, max 100). Empty state "No food categories are listed
yet. Please check back soon."

### 7.2 Category detail — `/{locale}/categories/{slug}`

`http://localhost:3000/en/categories/main-courses`

| Control | Parameter | Values |
| --- | --- | --- |
| Sort recipes | `?sort=` | `newest` (default), `rating`, `time` |
| Pagination | `?page=` `?pageSize=` | recipe list default 12, max 100 |

- Sort links are plain links that apply immediately and reset to page 1.
- The page also shows the parent category ("Part of"), subcategories, related categories
  (parent/child/sibling with a relation label), and the countries cooking this category
  with per-country recipe counts.
- Empty state for a valid category with no recipes: "No recipes have been published in
  this category yet. Explore its related categories or the countries cooking it below, or
  check back soon."
- Unknown/inactive slug → 404.

---

## 8. Search — `/{locale}/search`

`http://localhost:3000/en/search` · `http://localhost:3000/fa/search`

The search page is a server-rendered GET form. **All state is in the URL**, so a result
set can be bookmarked, shared, or re-opened in the other language. No JavaScript is
needed for the core flow.

### 8.1 What the page shows

1. Language row (`English` / `فارسی`) — same query string, other prefix.
2. **Filter panel** (`src/components/search/FilterPanel.tsx`) — the GET form.
3. **Sort row** — links for `Most relevant`, `Newest`, `Highest rated`, `Quickest`,
   `Most popular`; the active one is bold.
4. **Result line** — "`N` recipes found", then ", showing X to Y of Z" when there are
   results, then "(N filters active)" when any filter is set.
5. **Result cards** or an **empty state**.
6. **Pagination** — previous / next and up to 7 numbered links with ellipses.

### 8.2 Which filters exist (exactly)

Every control's `name` is the query parameter below; submitting the form produces the
shareable URL.

| Field label (EN) | Query param | Type / accepted values | Default if absent or invalid |
| --- | --- | --- | --- |
| Search text | `q` | Text, max 120 characters. Matches recipe **names and descriptions** in both English and Persian. | empty |
| Ingredient | `ingredient` | Text, max 120 characters. Matches **ingredient names** in both languages. | empty |
| Country | `country` | Country slug (e.g. `iran`) | any |
| Category | `category` | Category slug (e.g. `soups`) | any |
| Difficulty | `difficulty` | `easy`, `medium`, `hard` | any |
| Dietary preferences | `diet` | Slug list, comma-separated or repeated. **Every** value must be present. | none |
| Exclude allergens | `exclude` | Slug list, comma-separated or repeated. **No** listed allergen may be present. | none |
| Prep time (minutes) | `minPrep`, `maxPrep` | Integers ≥ 0 | unbounded |
| Cook time (minutes) | `minCook`, `maxCook` | Integers ≥ 0 | unbounded |
| Total time (minutes) | `minTime`, `maxTime` | Integers ≥ 0 | unbounded |
| Servings | `minServings`, `maxServings` | Integers ≥ 0 | unbounded |
| Minimum food rating | `minRating` | 0–5, at most two decimals (`4`, `4.5`, `4.25`) | none |
| Minimum popularity | `minPopularity` | Integer 0–100 | none |
| Access | `premium` | `free` or `premium` | any |
| Sort results | `sort` | `relevance` (default), `newest`, `rating`, `time`, `popularity` | `relevance` |
| Page | `page` | Integer ≥ 1 | 1 |
| Page size | `pageSize` | Integer 1–48 (no visible control; edit the URL) | 12 |

Details behind the table (`src/server/domain/search/query-state.ts`):

- Text values are whitespace-collapsed and cut at 120 characters. Slug values are
  lower-cased and must match `a-z0-9` separated by hyphens; anything else is dropped.
- A list parameter (`diet`, `exclude`) accepts commas and/or repeated parameters; values
  are de-duplicated, sorted and capped at **12 per list**.
- `diet` and `exclude` values are slugs. The panel offers the values actually present on
  published recipes (union with whatever you typed), so the checkbox list grows with the
  catalogue. Known labels exist for `vegan`, `vegetarian`, `gluten-free`, `dairy-free`,
  `high-protein` (diet) and `milk`, `gluten`, `egg`, `nuts`, `soy`, `sesame` (allergen);
  any other slug is shown humanized (`tree-nuts` → "Tree nuts").
- `pageSize` defaults to 12 and is capped at 48; `page` is capped at 100000. Non-numeric,
  negative or decimal values are ignored and the default is used.
- **Sort, page and pageSize are not counted as filters** in the "N filters active" line.
- Because the form is a plain GET form, **changes are not applied until you press
  "Apply filters"**. Type/edit, then submit. "Clear filters" links to bare
  `/{locale}/search`.

### 8.3 Ranking (sort) rules

The five orderings are fixed SQL clauses selected by key; user text never reaches
`ORDER BY` (`src/server/repositories/recipe-search.repository.ts`):

| Sort | Order |
| --- | --- |
| `relevance` | featured first, then `popularity_score DESC`, then `food_rating_avg DESC`, then `food_rating_count DESC`, then `id ASC` |
| `newest` | `published_at DESC`, then `id ASC` |
| `rating` | `food_rating_avg DESC`, `food_rating_count DESC`, `id ASC` |
| `time` | `total_minutes ASC`, `id ASC` |
| `popularity` | `popularity_score DESC`, `id ASC` |

There is **no free-text relevance score**: `relevance` is the fixed editorial ordering
above, applied after your filters. The sort links reset `page` to 1; the sort `<select>`
inside the form is applied when you submit.

### 8.4 Matching rules

- Only **published, non-deleted** recipes can appear.
- Free text (`q`) is a `LIKE '%term%'` over `name_en`, `name_fa`, `description_en`,
  `description_fa` — one substring, matched against **both languages**, so a query typed
  in Persian finds English recipes and vice versa.
- `ingredient` is a substring match over the ingredient names (both languages), using an
  `EXISTS` subquery on the recipe's ingredients.
- `%`, `_` and `\` typed by the visitor are escaped and matched literally.
- `country` and `category` compare against the slug column, not the display name; a
  wrong slug simply matches nothing.
- `diet` requires every requested flag; `exclude` rejects any recipe carrying a listed
  allergen.
- `premium=free` → `is_premium = 0`; `premium=premium` → `is_premium = 1`. **The search
  page does not gate access** — free visitors can see premium recipes in results; the
  filter only classifies them.
- Visibility is not affected by locale: switching `/en/search` ↔ `/fa/search` keeps the
  result set and changes only labels, names and formatting.

### 8.5 Empty states, counts and pagination

- **Zero results** is a normal page, never a 404. Two messages are used:
  - no filters at all: "No recipes match this search yet. Try different keywords or filters."
  - at least one filter: "No recipes match the selected filters. Try removing a filter or
    widening your search."
  The wrapper renders `<EmptyState>` with a "Nothing here yet" heading and a
  `data-message-key` attribute identifying the message.
- The count sentence reflects the **total** matches, not the rows on the page; the range
  sentence reads "Showing X to Y of Z".
- Pagination keeps every active filter and changes only `page`; page 1 omits `page`.
  Up to 7 numbered links plus ellipses are shown.
- A hand-edited `page` beyond the last page is clamped in the pagination controls and in
  the count line, but the query itself still runs with the requested page — the list can
  therefore come back empty while the controls point at the last page. Use the controls
  to recover.
- If the result set is empty, no page links are rendered.

### 8.6 Worked example

```
http://localhost:3000/en/search?ingredient=rice&difficulty=easy&diet=vegetarian&maxTime=60&sort=time
```

Reads as: recipes with an ingredient whose name contains "rice", difficulty Easy,
labelled vegetarian, ready in 60 minutes or less, quickest first. Switching language:

```
http://localhost:3000/fa/search?ingredient=rice&difficulty=easy&diet=vegetarian&maxTime=60&sort=time
```

The same URL with `/fa` returns the same matches with Persian names and labels; the query
string is unchanged because locale is not part of it.

A URL with values that were copied from a mapping sheet still works:

```
http://localhost:3000/en/search?country=iran&category=main-courses&premium=free&minPopularity=50&pageSize=24
```

### 8.7 Tips

- Change one thing at a time. Watch the count line to see how many matches you lose.
- Use `exclude` for allergens, not `diet`, so "no milk" removes recipes rather than
  requiring a flag.
- The ingredient box is a substring test, not a parser: `"rice"` matches "basmati rice";
  `"rice, lamb"` matches nothing, because it is one literal string.
- Use `sort=time` with `maxTime` to plan a quick dinner; use `sort=rating` when quality
  matters more than speed.
- To share a search, copy the address bar; it contains the whole state.
- To drop everything, click "Clear filters" or open `/{locale}/search` with no query.

### 8.8 Limits (what search does not do yet)

- **No region filter.** Country only. (Region data exists, and region pages filter by
  region, but search has no `region` parameter.)
- **No tag filter, no keyword/alternate-name field, no "editor pick" filter, no creator
  filter, no video filter, no nutrition filter.** The PRD lists several of these; the URL
  vocabulary has no parameter for them.
- **No typo tolerance and no synonyms.** One literal substring per field; `"tomatos"` and
  `"tomato"` are different queries. Matching is case-insensitive for Latin letters and
  exact for non-Latin scripts.
- **No ingredient combinations**: a single `ingredient` term, not "must have X and Y".
- `q` does **not** search ingredients — that is what the separate `ingredient` field is for.
- No partial-combination fallback: too many filters simply yields zero results.
- No saved searches, no search history, no personalised ranking.
- **Premium recipes are listed to everyone**; the `premium` filter classifies only.
- `pageSize` has no on-page control; it is preserved by a hidden field only when it is
  not the default, so you must set it in the URL.

---

## 9. Example URLs to try

| Purpose | URL |
| --- | --- |
| Country index | `http://localhost:3000/en/countries` |
| One country | `http://localhost:3000/en/countries/iran` |
| Region index | `http://localhost:3000/fa/regions` |
| One region | `http://localhost:3000/fa/regions/gilan` |
| Category index | `http://localhost:3000/en/categories` |
| One category, highest rated | `http://localhost:3000/en/categories/desserts?sort=rating` |
| Country list, second page, 50 per page | `http://localhost:3000/en/countries?page=2&pageSize=50` |
| Empty search | `http://localhost:3000/en/search` |
| Search by ingredient | `http://localhost:3000/en/search?ingredient=saffron` |
| Search text in Persian | `http://localhost:3000/fa/search?q=%D8%B1%D8%B3%D8%AA%D9%87` |
| Vegetarian, free, quick | `http://localhost:3000/en/search?diet=vegetarian&premium=free&maxTime=30&sort=time` |
| Exclude a set of allergens | `http://localhost:3000/en/search?exclude=milk,gluten,nuts` |
| Page 2 of a filtered search | `http://localhost:3000/en/search?category=soups&page=2` |

---

## 10. Troubleshooting

| Symptom | Cause | What to do |
| --- | --- | --- |
| Clicking "Apply filters" changes the URL but results look wrong | The URL echoes what you submitted, including some values that were ignored by the parser | Check the active-count line; remove suspicious values ("Clear filters") and re-apply |
| A filter value has no effect | Malformed or unsupported value silently falls back to the default (`difficulty=expert`, `minRating=6`, `minRating=4.567`, `page=0`, `premium=both`) | Use the documented values in §8.2 |
| Every result disappears | An impossible combination, often `min` greater than `max`, or `diet` flags that no recipe carries | Widen the filters one at a time |
| The page is empty although the pagination says page 2 exists | `page` was hand-edited beyond the last page | Go back via the pagination links |
| Recipe/country/category/region link returns 404 | Slug unknown, typo'd, or the record is inactive/unpublished | Check the slug on the index page |
| Region page shows the wrong country's region | Region slugs are only unique per country | Add `?country={countrySlug}` |
| `/de/...` shows English text | The locale prefix is not validated; unknown prefixes resolve to English | Use `/en` or `/fa` |
| "Clear filters" resets page size too | It links to the bare search path | Re-enter `pageSize` in the URL |
| A country/category page has no recipes but the category looks valid | Valid record with no published recipes | The page is correct; it shows the localized empty state |
| The homepage URL 404s | There is no `/[locale]` homepage page in this delivery | Start at `/{locale}/countries` or `/{locale}/search` |

---

## 11. Current status (be honest)

Verified against this checkout, not inferred:

- **Tests:** `npm test` (Node's built-in runner) reports **715 tests, 715 pass, 0 fail**
  here. The delivery note says 714 pass / 1 fail; the failing case is the PWA icon check
  in `test/pwa.test.mjs`, which passes locally because `public/icons/*.png` exists on
  disk but is tracked by nothing (`git status` shows `?? public/icons/`). A fresh clone of
  the PR will not have those files and will see the 1 failure. Tests exercise the domain
  layer (parsers, loaders, repositories, renderers) — **they do not render pages**, so
  they pass while the app is unbuildable.
- **No root layout (`src/app/layout.tsx`)** → `npx next build` fails for every page with
  "doesn't have a root layout". No page in this guide can be served today.
- **`npx tsc --noEmit` reports 270 errors** (142× TS2591 missing Node types, 71× TS2339,
  20× TS7006, plus unresolved `next/navigation` imports). `npm run build` is not
  `next build`; it only regenerates PWA assets (`scripts/build-pwa.mjs`).
- **Implemented and covered by tests** (what the product would do once a layout lands):
  country/region/category index and detail loaders, their empty states and pagination,
  the search parser, search SQL, sorting, pagination, empty states, the filter form, the
  dictionary and RTL shell, and `assembleHomepage`.
- **Reachable in a browser today:** nothing. Intended reachable surfaces, once the layout
  exists: `/en`+`/fa` countries, regions, categories, search, recipe detail, cooking mode,
  login/register (no homepage).
- **Missing routes:** `/[locale]` homepage page (so the homepage modules of §4.1 have no
  renderer), `src/app/sitemap.ts`, `src/app/robots.ts`.
- **Discovery gaps versus the PRD:** no region filter in search, no typo tolerance or
  synonyms, no tag/keyword/nutrition/creator/video filters, no world map, no featured
  creators/collections UI, no `/[locale]` home, and taxonomy names come from the locale
  column without falling back to the other language.
