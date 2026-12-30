# Cookella — Recipes and Cooking Mode (End-User Guide)

> **Update (commit `2dc55c0` on `orchestrator/run-3qj038s6`):** the delivery blockers described in this guide are fixed — `npm test` 718/718, `npx tsc --noEmit` 0 errors, `npm run build` runs the PWA step and `next build`, and a smoke run returns 200 for `/en`, `/fa`, `/en/countries`, `/fa/categories`, `/en/search`, `/en/recipes/ghormeh-sabzi`, `/robots.txt`, `/sitemap.xml` with `<html lang="fa" dir="rtl">`. Where a section below still calls a P0 gap open, read it as the finding that has since been closed; the full list and the remaining gaps are in `00-qa-code-review.md` → *Resolution status*.


A recipe's detail page and the hands-on cooking mode: what a reader sees, what each
control does, how scaling and metric/imperial switching work, and what is saved in the
browser. Written for a non-technical reader with URLs and examples so the behaviour can
be checked by hand.

Inspected tree: `orchestrator/run-3qj038s6` (PR #1), HEAD `c17b04e`. Paths are relative to
the repo root. Requirement references (`PRD §x`) point to
`docs/COOKELLA-PRODUCT-REQUIREMENTS.md`.

---

## 1. Who this guide is for

- Visitors opening a recipe and following the method.
- Anyone cooking from a phone or tablet and relying on the cooking mode.
- Support staff explaining "why did the numbers change?" or "where did my progress go?".
- Developers verifying the page against the domain code.

No account is needed: the recipe page and the cooking mode are public for every
**published** recipe.

## 2. Prerequisites

| Need | Detail |
| --- | --- |
| Running app | `npm install`, `npm run seed`, `npm run dev`, open `http://localhost:3000`. |
| A published recipe slug | From the seed catalogue, e.g. `ghormeh-sabzi`, `persian-saffron-rice`, `spaghetti-carbonara`. Find slugs on `/{locale}/countries`, `/{locale}/categories` or `/{locale}/search`. |
| Browser storage enabled | Cooking progress is kept in `localStorage`; private mode or blocked storage means progress lasts only for the tab's lifetime (see §10). |
| Site base URL | Examples use `http://localhost:3000`; use your domain. |

> **Current status (read before testing).** The recipe and cooking code is complete and
> covered by tests, but **no page is served in this delivery**: `src/app/layout.tsx` (root
> layout) is missing, so `npx next build` fails with "doesn't have a root layout" and
> `npx tsc --noEmit` reports 270 errors. The URLs below are the intended routes produced
> by the page files; they can be exercised once a root layout exists. See §14 for the exact
> state, including the SEO and PWA gaps.

---

## 3. Routes at a glance

| Page | URL | Notes |
| --- | --- | --- |
| Recipe detail | `/{locale}/recipes/{slug}` | Public, published recipes only; `?servings=` and `?units=` optional |
| Cooking mode | `/{locale}/cook/{recipeSlug}` | Public, same published recipes; marked `noindex` |
| Recipe list | `/{locale}/search`, `/{locale}/countries/{slug}`, … | Where to find slugs |

Both pages use `notFound()` for an unknown, unpublished or deleted slug, so a wrong URL
returns a 404 rather than an empty page.

---

## 4. Recipe detail page — walkthrough

Example: `http://localhost:3000/en/recipes/ghormeh-sabzi` ·
`http://localhost:3000/fa/recipes/ghormeh-sabzi`

Open the page top to bottom; this is the exact order of the sections.

### 4.1 Header

| Element | What it shows |
| --- | --- |
| Breadcrumb | "All recipes" link to `/{locale}/search` |
| Title (`h1`) | Localized recipe name (approved translation first, then the base column) |
| Premium badge | Shown only when the recipe is premium |
| Description | Localized description; if empty, "No description is available for this recipe yet." |
| Meta list | **Origin** (country name, or region name when the country is absent), **Category**, **Difficulty** (`Easy` / `Medium` / `Hard`), **Timing** (preparation · cooking · total), and the ingredient heading with the serving label ("Serves 4") |
| Cooking CTA | "Start cooking mode" link to `/{locale}/cook/{slug}`, with the hint "Step-by-step mode with timers and an ingredient checklist." |

There is no hero image on the page: the stored `image_url` is used only in social/SEO
metadata, not rendered.

### 4.2 Allergen warning

Shown only when the recipe carries allergens. It lists each allergen as a localized
label (from the recipe and its ingredients, de-duplicated), with the note that brands and
suppliers vary and guests should always be told. Treat it as an advisory, not a
substitute for reading labels.

### 4.3 Cultural background

Present when the recipe has a cultural/history note, under the heading "Cultural
background". Hidden entirely when the field is empty.

### 4.4 Ingredients block

A self-contained interactive block ("Ingredients"), described in §5.

### 4.5 Method

An ordered list (`<ol>`) of steps. Each step shows:

- the instruction text (localized);
- a duration label (`{minutes} min`, localized) when the step carries a duration;
- a **Tip** aside when a tip exists;
- a **Safety note** aside when a safety note exists.

If the recipe has no steps, the page prints "No method steps have been published for this
recipe yet." instead of an empty list.

### 4.6 Nutrition

- An accuracy line comes first: "Estimated values", "Calculated values" or "Verified
  values". The repository currently always supplies `estimated`, so expect
  "Estimated values".
- The table has one row per nutrient (calories, protein, carbohydrates, fat, fiber, sugar,
  sodium, saturated fat, cholesterol — localized) and two numeric columns: **Per serving**
  and **Total for {servings} servings**, the latter computed for the serving count you
  selected in the ingredients block.
- With no nutrition data the section shows a dash.

### 4.7 Ratings

Two independent summaries are shown side by side:

| Block | Meaning |
| --- | --- |
| Food rating | How the dish tasted |
| Tutorial rating | How clear and useful the method was |

Each shows the average to one decimal, "out of 5", and the count ("No ratings yet",
"1 rating", "N ratings"). Star distributions exist in the data model but are **not**
rendered on this page; you can only see the average and the count. Ratings are not
submitted from this page — there is no rating form yet.

### 4.8 Tags

The localized tag names, when the recipe has tags. Tags are display-only; they do not
link to a tag page and search has no tag filter.

### 4.9 Footer

- **Attribution** — the source/attribution text, always shown (falls back to "Cookella
  community" when the field is empty).
- **Source URL** — a link when the recipe cites one.
- **Last reviewed** — a localized date when the record has one.

### 4.10 What the page does not show yet

The data model carries more than the template prints. Not rendered: dietary-flag badges
(vegan, vegetarian, gluten-free, …), the hero image, author/creator, published date,
related recipes, reviews/comments, ingredient substitutions, equipment, and any
favourite/save-offline control. Dietary flags exist in the view model and can appear in
other surfaces later; they are not visible to a reader today.

---

## 5. Ingredients: servings scaling and metric/imperial

The ingredient block is a client-side composite (`src/components/recipes/IngredientList.tsx`)
backed by pure state (`src/server/domain/recipes/ingredient-list.ts`) and the conversion
table (`src/server/domain/units/conversion.ts`). It works without any network call.

### 5.1 Controls

| Control | Accessibility | Behaviour |
| --- | --- | --- |
| `−` / `+` stepper | Two buttons labelled "Decrease servings" / "Increase servings"; the value is an `<output aria-live="polite">` | Whole servings from **1 to 99**, starting at the recipe's base servings. Buttons are disabled at the bounds. Every change rescales all quantities. |
| Servings readout | "4 servings" (localized, digits localized) | Announces the new value to screen readers |
| `Metric` / `Imperial` buttons | `aria-pressed` reflects the active system; labels "Show metric units" / "Show imperial units" | Switches the unit system for measurable lines. Initial system = the system of the recipe's first measured unit, or metric when none can be measured. |
| Ingredient list | `<ul aria-label="Recipe ingredients">`, each `<li>` with an accessible label and a numeric `data-quantity` | Shows the scaled, converted quantity, localized unit label, "(optional)" and the ingredient note when present |

Optional ingredients are marked "(optional)"; an ingredient with no quantity (for example
"salt to taste") is printed as "to taste" and is never scaled or converted.

### 5.2 How scaling works

- Scaling is linear: `quantity × (selected servings ÷ base servings)`.
- Each unit then applies its own rounding step, so values stay readable: teaspoons snap to
  quarter units, grams to whole grams, millilitres to steps of 5, and so on. Count units
  (piece, clove, slice, …) are scaled to whole items rather than fractionals.
- Fractions are rendered as common cooking fractions, localized: `1 1/2` in English,
  `۱ و ۱/۲` in Persian.
- Scaling and conversion are sequential (scale first, then convert), and the density is
  always forwarded so a display never invents a number.

### 5.3 Metric/imperial and density

- Volume units belong to one system each: metric `ml`/`l`, imperial `cup`/`tbsp`/`tsp`/
  `fl-oz`/`pint`/`quart`/`gallon`. Mass similarly (`mg`, `g`, `kg` vs `oz`, `lb`).
- Converting **within** a dimension (a volume expression shown in another volume unit)
  needs no density. Converting **across** dimensions (cups of flour → grams) needs the
  ingredient's density in grams per millilitre.
- Densities are declared per ingredient, not guessed: water 1.00, milk 1.03, oil 0.92,
  flour 0.53, rice 0.78, sugar 0.85, butter 0.911, honey 1.42, salt 1.20 (g/ml), with
  aliases such as "all-purpose flour" → `flour`. If there is no density, the conversion is
  refused rather than approximated.
- Count units (`piece`, `clove`, `pinch`, `can`, …) and unitless lines are **never**
  converted between systems, even when a density exists.
- The `approximate` flag is set internally when a conversion crossed volume↔mass, but the
  current ingredient UI does not surface it; if a number looks odd for a bulky ingredient,
  that is usually why.

### 5.4 URL parameters (initial state only)

| Parameter | Accepted | Effect |
| --- | --- | --- |
| `?servings=` | Positive integer; values above 99 clamp to 99; non-numeric/zero ignored | Starting serving count. Default: the recipe's base servings. |
| `?units=` | `metric` or `imperial` (case-insensitive); anything else ignored | Starting unit system. Default: the recipe's first measured unit. |

Examples:

```
http://localhost:3000/en/recipes/persian-saffron-rice?servings=8&units=imperial
http://localhost:3000/fa/recipes/persian-saffron-rice?servings=2
```

The two controls in the page change the numbers live, **but the address bar is not
rewritten** and no request is made. A link with `?servings=` sets the starting point only;
after that, everything happens in memory. Neither setting is saved between visits.

---

## 6. Cooking mode — walkthrough

URL: `http://localhost:3000/en/cook/ghormeh-sabzi` ·
`http://localhost:3000/fa/cook/ghormeh-sabzi`

The cooking surface (`src/components/cooking/CookingMode.tsx`) is a single page, one step
at a time, built for a phone in a kitchen. It loads the same published recipe, localizes
it, and renders no remote asset (only the same-origin stylesheet
`/styles/cooking-mode.css`).

### 6.1 Layout and controls

| Area | Content | Control |
| --- | --- | --- |
| Header | "Back to recipe" link and the recipe title | Link back to `/{locale}/recipes/{slug}` |
| Progress | A `role="progressbar"` with `aria-valuenow`/`aria-valuetext`, and "Step X of Y" | Progress is the position of the current step: first of four = 25%, last = 100%; a recipe with no steps reports 0% |
| Step panel | Heading "Step N", the instruction, "About N minutes" when a duration exists, Tip and Safety note asides | — |
| Timer panel | Present only when the step has a duration. Shows `MM:SS` as a `role="timer"` live region, plus a "Timer finished" status when done | `Start timer` → `Pause timer` → `Resume timer`, and `Reset timer` whenever a timer exists |
| Navigation | "Previous step" / "Next step" buttons | Clamped to the first and last step; the out-of-range button reports `aria-disabled` |
| Ingredient checklist | Every ingredient with its name, base quantity and unit, optional marker and note | A native checkbox per ingredient; checking it is remembered in the session |
| Keyboard | — | `ArrowRight` = next step, `ArrowLeft` = previous step, ignored while typing in a form field |

Notes:
- The timer length is the step's duration in minutes; the panel is not shown for steps
  without a duration, so there is nothing to start on those.
- Arrow keys are **not** mirrored for right-to-left: `ArrowRight` still means "next" on
  Persian pages.
- The model supports a "completed" session and a "Finish cooking" state, but the current
  UI does not render a Finish button; the last step simply has `Next step` disabled.
- There is no voice control, no screen wake-lock and no push/desktop notification; "Timer
  finished" is an on-page message. Do not rely on it with the phone locked.
- The serving count is carried into the session but is not adjustable on this screen; use
  the ingredient block on the recipe page for that.

### 6.2 What is saved, and where

State is persisted to `localStorage` through the offline storage adapter, with these keys:

```
cookella.offline.v1.cooking-session-index
cookella.offline.v1.cooking-session.<encodeURIComponent(recipeSlug)>
```

Saved fields: recipe id (slug), title, locale, status, current step index, total steps,
completed step ids, checked ingredient ids, timers (id, label, duration, remaining, status),
servings, startedAt/updatedAt.

Behaviour:

- Restore happens **after** mount, so the first paint matches the server HTML and then the
  saved session is applied. Restoring clamps the step index to the recipe's step count and
  drops step/ingredient ids that no longer exist (so an edited recipe cannot leave you on a
  phantom step).
- A reload returns you to the same step, with the same checklist and the same timer
  remaining time. A timer that was `running` keeps counting down; one that was `paused`
  stays paused.
- Progress is per recipe **per slug**, not per language: `/en/cook/x` and `/fa/cook/x` read
  the same session record.
- Persistence is best-effort: if storage is full or blocked, the cooking session continues
  in memory and the error is swallowed.
- To start over, use `Reset timer` per step and uncheck boxes, or clear site data for the
  origin. There is no "clear all cooking progress" button.

---

## 7. SEO output for these pages

Implemented through Next's metadata API, not through visible markup.

### 7.1 Recipe page metadata (`generateMetadata`)

| Field | Value |
| --- | --- |
| `<title>` | `{recipe name} — Cookella` |
| `description` | Localized description, or the fallback sentence when empty |
| `keywords` | The recipe's tag names (localized) |
| `canonical` | Absolute URL of the page for the current locale, path `/recipes/{slug}` |
| `hreflang` | `en` → `/en/recipes/{slug}`, `fa` → `/fa/recipes/{slug}`, `x-default` → default locale |
| Open Graph | `type: article`, title, description, url (canonical), locale, site name, image when the recipe has one |
| Twitter | Card, title, description, image when available |
| Article times | `publishedTime` = recipe publish date, `modifiedTime` = last-reviewed date |
| Robots | Indexable by default |

Important detail: the metadata builder falls back to the configured default site origin
`https://cookella.example` because the page does not pass a site URL. Unless the
deployment configures that, canonicals, hreflang and Open Graph URLs will point at
`cookella.example`, not at your domain — check this before launch.

### 7.2 Cooking mode metadata

`title` = "Cooking mode — {slug} — Cookella", and **`robots: noindex, follow`** so the
step-by-step kitchen view is not indexed while its links still count. No canonical or
hreflang is emitted for this route.

### 7.3 JSON-LD

A complete Schema.org `Recipe` builder exists and is unit-tested
(`buildRecipeJsonLd` in `src/server/domain/seo/jsonld.ts`: prep/cook/total ISO durations,
yield, category, cuisine, keywords, ingredients, HowToStep instructions, NutritionInformation,
author, aggregate rating, images), **but no page injects it**. There is no
`<script type="application/ld+json">` in the recipe page or in any component. So no rich
result can be produced today.

### 7.4 Not present

- No `src/app/sitemap.ts` and no `src/app/robots.ts` route (the domain builders
  `renderSitemapXml` / robots helpers exist and are tested, but nothing serves them).
- Discovery and search pages have no `generateMetadata` — only the recipe page and the
  cooking page do.
- No localized slugs: the slug is shared across locales; only the URL prefix differs.

---

## 8. Offline (PWA) behaviour for recipe and cooking pages

The service worker (`public/sw.js`, generated by `scripts/build-pwa.mjs`) is written for
this content, with these intents:

- **Precache** (`cookella-<version>` shell cache): `/`, `/en`, `/fa`, the icons, the three
  web manifests, `/offline.html`, `/scripts/cooking-mode.js`, `/styles/cooking-mode.css`,
  `/styles/pwa.css`.
- **Navigation requests** (documents, including recipe pages): network first, written to
  the cache for the matching path (`recipes-…` for `/{locale}/recipes/{slug}`,
  `cooking-…` for `/{locale}/cook/…`), falling back to the cached copy (ignoring the query
  string), then to `/offline.html`, then to a built-in 503 "You are offline" page.
- **Cooking assets** (`/scripts/cooking-mode.js`, `/styles/cooking-mode.css`) and cooking
  routes: cache first — so a recipe you opened once and its cooking page come back
  offline.
- A recipe page visited while online keeps its cookie-free cached HTML; `localStorage`
  holds your cooking progress, so the two together allow finishing a started recipe
  offline.
- Cache versioning is a hash in the cache name; a new build drops the previous caches on
  activate.

Limits to know:

- **Nothing registers the service worker.** There is no `navigator.serviceWorker.register`
  call anywhere in `src/` or `public/`; a root layout would normally do it. Until that
  exists, none of the above is active in a browser.
- The precache list contains `/en` and `/fa`, which are 404 today (no localised homepage).
  `cache.addAll` rejects if any URL fails, so the service worker install itself will fail
  until those routes exist or the list changes.
- Offline saving is route-based, not a user-chosen "save recipe" list. The storage adapter
  supports a saved-recipe index, but no recipe page exposes a save control yet.

---

## 9. Example URLs

| Purpose | URL |
| --- | --- |
| Recipe, English | `http://localhost:3000/en/recipes/ghormeh-sabzi` |
| Recipe, Persian | `http://localhost:3000/fa/recipes/ghormeh-sabzi` |
| Scaled to 8 servings | `http://localhost:3000/en/recipes/ghormeh-sabzi?servings=8` |
| Imperial display | `http://localhost:3000/en/recipes/ghormeh-sabzi?units=imperial` |
| Scaled and imperial | `http://localhost:3000/en/recipes/persian-saffron-rice?servings=2&units=imperial` |
| Cooking mode, English | `http://localhost:3000/en/cook/ghormeh-sabzi` |
| Cooking mode, Persian | `http://localhost:3000/fa/cook/ghormeh-sabzi` |
| A recipe with no rating yet | any seeded recipe not yet rated; the ratings block shows "No ratings yet" |
| A premium recipe | `http://localhost:3000/en/recipes/chicken-tikka-masala` (premium badge) |

---

## 10. Troubleshooting

| Symptom | Cause | What to do |
| --- | --- | --- |
| 404 on a recipe or cooking URL | Slug unknown, typed wrong, or the recipe is not `published`, is deleted, or the root layout is missing (nothing is served at all in this delivery) | Copy the slug from a discovery page; unpublished recipes are deliberately 404 |
| 404 on `/en/cook/<slug>` but the recipe page works | The cooking loader also requires `status = 'published'` and no soft delete | Same slug must be published; there is no separate "cook" flag |
| Persian page shows English ingredient names or step text | Ingredient names and step instructions are read from the requested language column without falling back; only the recipe name, description, cultural background, notes, tips and safety notes fall back to the other language | This is a content gap: the record needs a Persian translation for those fields |
| A whole section is missing (allergens, cultural background, tags, nutrition, source URL) | The data is empty for that field; those blocks render only when present | Add the content; the page is behaving as designed |
| Ingredients do not change when `?servings=8` is in the URL | More than 99 was requested (clamped to 99), or the value is not a positive whole number (ignored) | Use `1`–`99`; remember the URL only sets the initial value |
| `?units=imperial` seems ignored | The value must be exactly `metric` or `imperial` (case-insensitive); otherwise the default is kept | Fix the spelling |
| A quantity shows an odd number or does not convert | The line is count-based or has no unit ("2 onions", "salt to taste"), or the ingredient has no density for a volume↔mass conversion | Add a density to the ingredient, or accept that count units stay as they are |
| Nutrient totals show `—` | No nutrition data stored for the recipe | Add nutrition data with an accuracy label |
| Cooking progress disappears | `localStorage` blocked (private mode, site data cleared) or a different browser/device | Use a normal window; progress is per browser, not per account |
| Timer does not alert you | There are no system notifications or wake-lock; the alert is an on-page message | Keep the screen on and the page visible |
| Reload restores the wrong step | The recipe's steps changed since the session was saved; restore clamps to the current step count and drops unknown ids | Start again from step 1 |
| Number formatting looks different in Persian | Digits, dates and fractions are localized (Persian digits/calendar) | Expected |
| Search/canonical URLs point to `cookella.example` | The default site origin is used because no site URL is passed | Configure the deployment's site origin |

---

## 11. Limits

- Detail page: no dietary-flag badges, no hero image, no related recipes, no reviews or
  rating submission, no substitution/equipment sections, no favourite/save control, no
  print/export button.
- Scaling is arithmetic, not food-science: no pan-size or timing adjustments when servings
  change, and no warning when a scaled quantity is implausible.
- Nutrition is per-serving with an accuracy label; the stored values are taken as
  `estimated`, and there is no per-ingredient breakdown.
- Metric/imperial conversions cross volume↔mass only when a density is declared; otherwise
  they are refused, and the UI does not mark which lines were approximated.
- Cooking mode: no voice control, no wake-lock, no notifications, no adjustable servings on
  that screen, no "finish" button, and keyboard shortcuts are not RTL-mirrored.
- SEO: no JSON-LD emitted on the page, no sitemap/robots routes, no metadata for discovery
  pages, canonicals default to `cookella.example`, and slugs are not localized.
- Offline: no service-worker registration, precache list includes routes that 404, and
  there is no user-facing "save for offline" action.

---

## 12. Current status (be honest)

Verified against this checkout, not inferred:

- **Tests:** `npm test` reports **715 tests, 715 pass, 0 fail** here. The delivery note
  says 714 pass / 1 fail; the single failing case is the PWA icon check in
  `test/pwa.test.mjs`, which passes locally because `public/icons/*.png` exists on disk but
  is untracked (`git status`: `?? public/icons/`). A clean clone of the PR will lack those
  files and see that failure. These tests cover domain modules, repositories and HTML
  renderers — **they do not render Next.js pages**, so they pass while the app cannot build.
- **No root layout:** `src/app/layout.tsx` is absent, so `npx next build` fails with
  "doesn't have a root layout" for every page. Both routes in this guide exist as page
  files but cannot be served today.
- **`npx tsc --noEmit` reports 270 errors** (142× TS2591 missing Node types, 71× TS2339,
  20× TS7006, unresolved `next/navigation` / `next/headers`). `npm run build` only
  regenerates PWA assets (`scripts/build-pwa.mjs`); it is not `next build`.
- **Implemented and tested** (what the product will do once a layout lands): the recipe
  detail loader and view model (localized text, times, difficulty, servings, nutrition
  scaling, allergens, tags, dual ratings with average+count, attribution, last-reviewed
  date), the ingredient list reducer (servings 1–99, unit systems, density-aware
  conversion, fraction rendering, localized labels), the ordered steps rendering, the
  cooking-session reducer (step navigation, checklist, timers with start/pause/resume/
  reset, completion, progress), its `localStorage` persistence and restore, the pure HTML
  cooking renderer, the SEO metadata builder, JSON-LD builders, sitemap/robots builders,
  and the service worker generator.
- **Reachable in a browser today:** nothing (no build, no served route). Intended
  reachable surfaces once the layout exists: `/{locale}/recipes/{slug}` and
  `/{locale}/cook/{slug}`.
- **Gaps in the page layer** (present in domain code, absent from the rendered page): JSON-LD
  injection, dietary-flag display, hero image, related recipes, review/rating submission,
  serving count on the cooking screen, Finish-cooking action, service-worker registration,
  and a user-facing offline save.
- **Missing routes relevant to SEO:** `src/app/sitemap.ts`, `src/app/robots.ts`, and any
  `generateMetadata` on discovery/search pages.
