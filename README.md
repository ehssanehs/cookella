# Cookella

Cookella is an international, multilingual cooking-education and
food-discovery platform: a Next.js App Router application (React + strict
TypeScript) backed by a single SQLite file reached through Node's built-in
`node:sqlite` module — no ORM, no external database service, no API keys and
no network calls at runtime or in tests. The UI is bilingual (English `ltr`
and Persian `rtl`) with locale-routed pages under `/en` and `/fa`.

**Out of scope:** AI-generated cooking videos are out of scope for this
delivery. No video asset is created, rendered or stored anywhere in the
product, and no video-generation service is called — the "AI-Generated
Cooking Videos" section of `docs/COOKELLA-PRODUCT-REQUIREMENTS.md` is
deferred.

## Documentation

Bilingual guides (English and Persian) live under [`docs/guides/`](docs/guides/README.md):

- [Features and capabilities](docs/guides/en/01-features-and-capabilities.md) ·
  [Persian](docs/guides/fa/01-features-and-capabilities.md)
- Deployment: [Linux](docs/guides/en/02-deployment-linux.md) ·
  [cPanel](docs/guides/en/03-deployment-cpanel.md) ·
  [aaPanel](docs/guides/en/04-deployment-aapanel.md)
- [Updates and maintenance](docs/guides/en/05-updates-and-maintenance.md)
- User guides: [discovery and search](docs/guides/en/06-discovery-and-search.md) ·
  [recipes and cooking](docs/guides/en/07-recipes-and-cooking.md) ·
  [account, cookbook, shopping, meal plans](docs/guides/en/08-account-cookbook-shopping-meal-plans.md) ·
  [community, submissions, moderation](docs/guides/en/09-community-reviews-submissions-moderation.md) ·
  [admin and operations](docs/guides/en/10-admin-and-operations.md)
- [QA code review of this branch](docs/guides/en/00-qa-code-review.md) — read this before deploying:
  it lists the verified gaps (missing root layout, `tsc` errors, PWA-only build script, commit
  hygiene) with the fix order.

The Persian index is [`docs/guides/fa/README.md`](docs/guides/fa/README.md); every English guide has
a Persian counterpart in `docs/guides/fa/`.

## Prerequisites

- Node.js 24 or newer (verified on Node 26.x). Any release that ships
  `node:sqlite` and built-in TypeScript execution works; on Node 22.5–22.12
  and 23.0–23.3 the launchers add `--experimental-sqlite` automatically
  (`scripts/node-run.mjs`). Node.js 20 is not supported (no `node:sqlite`).
- npm 10 or newer.
- Nothing else: no database server, no API keys, no third-party accounts and
  no internet access are required. Installation, seeding, testing and the
  local payment/AI providers all run offline inside the workspace.

## Quickstart

```bash
npm install        # install dependencies (Next.js, React, TypeScript)
npm run seed       # create data/cookella.db, apply migrations, load sample data
npm run dev        # start the Next.js dev server on http://localhost:3000
```

Then open http://localhost:3000/en (English) or http://localhost:3000/fa
(Persian, right-to-left) and sign in with one of the demo accounts below.

## Commands

| Command | What it does |
| --- | --- |
| `npm install` | Installs the project dependencies (Next.js, React, TypeScript, type definitions) into `node_modules/`. No registry account, API key or runtime service is required; install once and the test/build/run cycle works offline. |
| `npm run dev` | Starts the Next.js development server (Turbopack) with hot reload on http://localhost:3000. |
| `npm run build` | Generates the PWA artifacts into `public/` (locale web manifests, PNG app icons, versioned service worker) and then runs the Next.js production build (`next build`), which produces `.next/` for `npm start`. Re-running the PWA step with unchanged inputs produces byte-identical files. |
| `npm start` | Serves the production build with `next start` on http://localhost:3000. Run `npm run build` first. |
| `npm run typecheck` | Runs `tsc --noEmit` over `src/`, `test/` and the Next.js generated types; it must report zero errors before shipping. |
| `npm test` | Runs the whole test suite with the built-in `node --test` runner (recursive discovery of the `test/*.test.mjs` files). No test framework dependency. |
| `npm run seed` | Applies pending migrations, then idempotently upserts the bilingual sample catalogue: taxonomy (countries, regions, categories, tags), 26 published recipes with localized names/descriptions, structured ingredients and ordered steps, demo accounts, plans/prices/entitlements, coupons, runtime config, homepage modules, SEO metadata and food-safety guidance. Flags: `--db <path>`, `--dry-run` (report only, write nothing). |
| `npm run db:migrate` | Applies pending SQL migrations from `src/db/migrations/` only (ordered, transactional, idempotent). Flags: `--db <path>`; honours `COOKELLA_DB`. |
| `npm run backup` | Copies the database to a timestamped, integrity-checked snapshot in `data/backups/` using `VACUUM INTO`, so no `-wal`/`-shm` sidecars are needed. Flags: `--db <path>`, `--dir <path>`. |
| `npm run restore` | Verifies a backup with `PRAGMA integrity_check`, stages it beside the target and atomically swaps it in. Usage: `npm run restore -- data/backups/cookella-<timestamp>.db [--db <path>]`. Stop the app before restoring. |
| `npm run pwa:build` | Runs only the PWA-artifact step of `npm run build` (the first half of the build). |

Both backup scripts print a JSON report and exit non-zero on failure. See
[Backup and restore](#backup-and-restore) for the full behaviour.

## Database

- Location: `./data/cookella.db`, relative to the project root. The file (and
  the `data/` directory) is created automatically on first use, in WAL mode
  with foreign keys enabled. `data/` is git-ignored — never commit the
  database or user uploads.
- Override: set `COOKELLA_DB=/path/to/file.db`, or pass `--db /path/to/file.db`
  to `seed`, `db:migrate`, `backup` or `restore`.
- Schema: ordered, idempotent SQL migrations in `src/db/migrations/`
  (`0001`–`0008`), applied by `npm run db:migrate`; `npm run seed` applies
  them too before writing sample data.
- Reset: stop the app, delete `data/cookella.db` (and any
  `data/cookella.db-wal` / `data/cookella.db-shm` sidecars), then run
  `npm run seed` to rebuild the schema and reload the complete sample
  catalogue. Alternatively, roll forward to a previous snapshot with
  `npm run restore -- data/backups/<file>.db`.
- Backups: `data/backups/cookella-<timestamp>.db` (single-file snapshots).

## Demo accounts

All demo e-mail addresses use the reserved `cookella.example` domain. These
credentials are for local development only and are created by `npm run seed`.

| Account | Role | Password |
| --- | --- | --- |
| `admin@cookella.example` | super admin | `CookellaAdmin!2026` |
| `editor@cookella.example` | editor | `CookellaDemo!2026` |
| `moderator@cookella.example` | moderator | `CookellaDemo!2026` |
| `translator@cookella.example` | translator (Persian UI) | `CookellaDemo!2026` |
| `demo@cookella.example` | user | `CookellaDemo!2026` |
| `chef@cookella.example` | creator (Persian UI) | `CookellaDemo!2026` |

**Admin login path:** sign in at `/en/login` (English) or `/fa/login`
(Persian). The form posts to the local `/api/auth/login` handler, which
verifies the scrypt password hash and sets the server-side `cookella_session`
cookie; logout revokes the session token. Sign in with
`admin@cookella.example` / `CookellaAdmin!2026` to exercise the super-admin
capabilities: role-restricted configuration, homepage modules, publication
workflow, moderation queues, SEO metadata and the audit trail. Editor,
moderator and translator accounts demonstrate the narrower permission sets.

## Local providers (payments and AI)

Both external integrations sit behind adapter interfaces whose only shipped
implementations are deterministic and local. The product never calls a
payment network or an external AI service:

- **Payments** — the `PaymentProvider` adapter interface
  (`src/server/domain/billing/payment-provider.ts`) with `LocalPaymentProvider`:
  charges and refunds derive stable identifiers from a hash of the request,
  approve every charge unless a test injects a decline rule, and perform no
  I/O. `BillingRepository.purchasePlan` bills through the registered adapter
  and atomically writes the subscription plus a paid invoice. Seeded billing
  data: plans `free`, `premium_monthly`, `premium_annual`; base currency
  `USD` with static-rate `EUR`/`GBP`/`IRR` pricing; coupons `WELCOME20`,
  `ANNUAL30`, `SAVE5` plus the expired fixture `EXPIRED25`.
- **AI** — every cooking tool (assistant, recipe generation, ingredient
  substitution, meal planning, image recognition) goes through one
  provider-agnostic adapter interface; the deterministic local provider is
  recorded as `provider = local`, `model = local-deterministic` (runtime
  config keys `ai_provider` / `ai_model`). Each invocation is a job row in
  `ai_jobs` carrying status, attempts, token usage and `cost_micros`; free
  and premium daily limits come from `ai_free_daily_limit` (5) and
  `ai_premium_daily_limit` (100), gated by per-feature entitlement switches
  (`ai_assistant_enabled`, …). Quotas, retries and cost tracking are entirely
  local.

## Seed data

`scripts/seed.ts` opens the database, applies every pending migration and
upserts a deterministic bilingual sample catalogue keyed by stable slugs,
codes, e-mail addresses and composite natural keys. It uses only the local
SQLite file and makes no network calls.

```bash
npm run seed                                  # seeds data/cookella.db
npm run seed -- --db /tmp/cookella-test.db    # seed another database file
npm run seed -- --dry-run                     # report counts, write nothing
```

`COOKELLA_DB` overrides the default database path when `--db` is not given.
The command prints a JSON report with `migrations.applied`, per-entity
`inserted` / `updated` / `unchanged` counts and totals. Re-running against the
same database inserts and updates nothing: row counts and ids stay identical.

Seeded tables: `countries`, `regions`, `categories`, `tags`, `users`, `plans`,
`plan_prices`, `entitlements`, `coupons`, `config`, `homepage_modules`,
`food_safety_content`, `seo_metadata`, `recipes`, `recipe_translations`,
`ingredients`, `steps` and `recipe_tags`.

### Plans, currencies and coupons

The seed creates three billing plans with distinct codes: `free` (tier `free`)
and the two premium tiers `premium_monthly` and `premium_annual`. Each plan
has bilingual names, features and a `plans` row, plus per-feature rows in
`entitlements`:

- Free: public recipes and shopping lists; `premium_recipes` disabled; capped
  AI allowances (`ai_assistant` 5, `ingredient_substitution` 3) with generation,
  meal planning and image recognition disabled.
- Premium (both plans): `premium_recipes` enabled and every AI feature enabled
  with an explicit numeric quota — `ai_assistant` 100, `ingredient_substitution`
  50, `recipe_generation` 30, `meal_planning` 20 and `image_recognition` 20.

Prices live in `plan_prices` for the base currency `USD` and three additional
currencies (`EUR`, `GBP`, `IRR`, the last priced for `IR`). Billing config is
stored in `config`: `base_currency` (`USD`), `default_currency`, and
`exchange_rates` — a static JSON table relative to the base currency
(`{"USD":1,"EUR":0.9,"GBP":0.8,"IRR":59000000}`, i.e. 1 USD equals that many
units of each currency). No live exchange-rate lookup is performed; changing
the rates is a `config` edit. `supported_currencies` lists every priced
currency.

Coupons are seeded in `coupons`: `WELCOME20` (20% off any premium plan),
`ANNUAL30` (30% off `premium_annual`) and `SAVE5` (fixed 500 USD cents off
`premium_monthly`) are enabled and inside their 2026–2035 validity window;
`EXPIRED25` (25% off) is enabled but expired on 2025-12-31, and exists as the
expired-promotion fixture. `test/seed-plans.test.mjs` asserts plan codes,
premium entitlements and AI quotas, base/additional currency pricing with
static-rate consistency, active vs expired coupons and identical plan, price
and coupon row counts after a second seed run.

The bilingual sample catalogue contains 6 countries with 15 regions across them
and 9 food categories, 12 tags, and 26 published recipes. Every recipe has
English and Persian names, descriptions, cultural background and approved
translation records, plus nutrition, dietary flags, allergens, quantified
ingredients with metric densities (including rice, flour, water, oil and milk)
and ordered steps with durations, tips and safety notes. `test/seed-catalogue.test.mjs`
asserts these invariants and that seeding twice leaves row counts unchanged.

Demo accounts (super admin, editor, moderator, translator, user and creator,
all on the `cookella.example` domain) are listed with roles and credentials in
[Demo accounts](#demo-accounts) above; they are created by `npm run seed`.

## Billing, subscriptions and entitlements

- `src/server/repositories/billing.repository.ts` — `BillingRepository` owns
  plans, per-currency/interval/country prices, entitlement rules, subscriptions,
  invoices, coupon redemptions and lifecycle events. `purchasePlan` charges
  through the registered payment adapter and atomically creates a subscription
  plus a paid invoice (`amountCents`, `discountCents`, `subtotalCents`,
  `currency`, `planCode`, `interval`, `status`, `issuedAt`); `renewSubscription`
  extends the period and issues the next invoice; `cancelSubscription` stops
  future renewals (at period end by default, or immediately);
  `syncExpirations` transitions lapsed periods and logs each transition in
  `subscription_events`; `billingHistory` returns invoices joined with plan and
  interval; `resolvePlanPrice` uses stored rows and falls back to a conversion
  from the configured `base_currency`, `default_currency`, `exchange_rates` and
  `supported_currencies` rows in `config`.
- `src/server/domain/billing/payment-provider.ts` — `PaymentProvider` adapter
  interface with `LocalPaymentProvider`, a deterministic offline provider that
  performs no network calls.
- `src/server/domain/billing/entitlements.ts` — `EntitlementService` resolves
  the caller's plan exclusively from stored subscription + entitlements rows
  (guests and free accounts resolve to the `free` plan). It enforces
  `premium_recipes` visibility, AI tool availability (plan enablement, positive
  quota, `ai_enabled` and per-feature switches) and downgrades on expiry before
  the next resolution. No method accepts client-supplied tier, plan or quota.
- `src/server/domain/billing/currency.ts` — `formatMoney` formats minor-unit
  amounts entirely through `Intl.NumberFormat` (currency symbols, digit shapes
  and zero-decimal currencies such as IRR/JPY), with `en`/`fa` locale support.
- Tests: `test/billing.repository.test.mjs`,
  `test/billing-entitlements.test.mjs`, `test/billing-currency.test.mjs`.

## Personal cookbook surface (favourites, collections, notes, history, export, print)

The authenticated cookbook area lives in `src/server/domain/cookbook/` and is
exposed through a thin Next.js route handler at
`src/app/api/cookbook/[[...segments]]/route.ts`. The handler resolves the
`cookella_session` cookie through `resolveSessionUserId` (the token module's
`verifySession`) and delegates to the framework-agnostic
`handleCookbookRequest`; every route returns `401` with
`{ "error": { "code": "UNAUTHORIZED" } }` when no valid session is present.

Modules:

- `catalog.ts` — `RecipeCatalog` read port with an in-memory `MapRecipeCatalog`
  (tests/tools) and `DatabaseRecipeCatalog` (localized recipes, ingredients and
  steps from the migrated SQLite file).
- `sorting.ts` — deterministic `recently_added` (default), `alphabetical` and
  `rating` ordering with recipe-id tiebreakers.
- `export.ts` — `buildCookbookExport` turns the repository payload into a
  user-scoped document; `renderCookbookExportJson` / `renderCookbookExportMarkdown`
  render it. Rows owned by another user are dropped even if a caller passes an
  over-broad payload, so private notes only ever contain the requesting user's
  own notes.
- `print.ts` — `renderCookbookPrintView` renders one self-contained HTML
  document: inline styles only, no links/buttons/inputs/forms/scripts and no
  external asset references. Recipe text is HTML-escaped and URL schemes are
  neutralised. `lang`/`dir` follow the locale (`fa` is `rtl`).
- `surface.ts` — `CookbookService` and view-model builders for favourites,
  collections, private notes, cooking history and saved AI recipes.
- `strings.ts` — en/fa UI labels for exports, print view and route errors.

Routes (prefix with `/en` or `/fa`; locale defaults to `en`):

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/cookbook` | overview: sorted favourites, collections, notes, history, saved AI |
| GET | `/cookbook/favorites?sort=recently_added\|alphabetical\|rating` | favourites list |
| POST / DELETE | `/cookbook/favorites`, `/cookbook/favorites/:recipeId` | add / remove favourite |
| GET / POST | `/cookbook/collections` | list / create collections |
| GET / PATCH / DELETE | `/cookbook/collections/:id` | collection detail / rename, describe, change visibility / delete |
| POST / DELETE | `/cookbook/collections/:id/items`, `/cookbook/collections/:id/items/:recipeId` | add / remove recipe |
| PUT | `/cookbook/collections/:id/order` | reorder items (`{ recipeIds }`) |
| GET / PUT / DELETE | `/cookbook/notes`, `/cookbook/notes/:recipeId` | private notes editor |
| GET / POST / DELETE | `/cookbook/history`, `/cookbook/history/:entryId` | mark cooked and cooking history |
| GET / POST / DELETE | `/cookbook/saved-ai`, `/cookbook/saved-ai/:id` | saved AI-generated recipes |
| GET | `/cookbook/export?format=json\|markdown` | downloadable attachment (`cookella-cookbook.json` / `.md`) |
| GET | `/cookbook/print` | printable HTML view |

Tests: `test/cookbook-export.test.mjs`, `test/cookbook-sort.test.mjs` and
`test/cookbook-routes.test.mjs` cover export validity and completeness, note
isolation, deterministic sorting, print-view safety, authorization and the
end-to-end route flow.

## Shopping lists (per-user persistence, aggregation, accessible view)

The shopping-list repository lives in
`src/server/repositories/shopping.repository.ts` and owns its own
`user_shopping_lists` / `user_shopping_list_items` tables, created idempotently
on construction. Every query is scoped by `user_id`; lists owned by another
user read as `null`/`[]`/`false`/`LIST_NOT_FOUND` and can never be mutated.

- `ShoppingRepository` — `createList`, `getList`, `listLists`, `renameList`,
  `setListStatus`, `deleteList`, `addRecipe` (scales structured ingredients
  from the recipe's base servings to the requested servings through the shared
  `scaleQuantity` rounding rules and replaces that recipe's previous lines),
  `addManualItem` (free text name, quantity, unit, category),
  `removeItem`, `setPurchased` (sets/clears `purchased_at`),
  `clearPurchased` (deletes only purchased lines), `listItems`, `getItem` and
  `getListView`.
- `getListView` returns `groups` (deterministic grocery-category order) and
  `items`, where lines with the same case-folded name, canonical unit (e.g.
  `grams` and `g`), category and purchased state are summed; unpurchased and
  purchased lines never merge. `aggregateShoppingItems` is exported as a pure
  function.
- `MapShoppingRecipeCatalog` (in-memory) and `DatabaseShoppingRecipeCatalog`
  (reads the migrated `recipes` + `ingredients` tables for en/fa names,
  quantities, units, densities and categories) implement the recipe read port.
- `src/server/domain/shopping/render.ts` renders the aggregated view as a
  standalone HTML document: `<html lang dir>` follows the locale (`fa` is
  `rtl`), each category group is a `<section aria-labelledby>` with its own
  `<h2 id>` heading, each aggregated line is a `<label for>` wrapping a
  checkbox whose `id` matches, and all user text is HTML-escaped.
- `src/server/domain/shopping/strings.ts` holds the en/fa labels;
  `routes.ts` is the framework-agnostic handler and
  `src/app/api/shopping/[[...segments]]/route.ts` is the thin Next.js adapter
  (session cookie `cookella_session`, 401 when anonymous).

Routes (prefix with `/en` or `/fa`; locale defaults to `en`):

| Method | Path | Purpose |
| --- | --- | --- |
| GET / POST | `/shopping-lists` | list the user's lists / create `{ title }` |
| GET | `/shopping-lists/:id?format=html` | aggregated view as JSON or accessible HTML |
| PATCH / DELETE | `/shopping-lists/:id` | rename, change status / delete |
| POST | `/shopping-lists/:id/recipes` | add a recipe scaled to `{ recipeId, servings? }` |
| GET / POST | `/shopping-lists/:id/items` | raw lines / add manual `{ name, quantity?, unit?, category? }` |
| PATCH / DELETE | `/shopping-lists/:id/items/:itemId` | mark `{ purchased }` / remove |
| POST | `/shopping-lists/:id/clear-purchased` | delete only purchased lines |

Tests: `test/shopping.repository.test.mjs`, `test/shopping-render.test.mjs`
and `test/shopping-routes.test.mjs` cover scaled recipe lines and aggregation,
manual items, removal/purchase/clear-purchased semantics, cross-user isolation,
file persistence, accessible grouped markup and route authorization.

## Recipe detail page (`/[locale]/recipes/[slug]`)

The public recipe page lives at `/[locale]/recipes/<slug>` for both locales
(`/en/recipes/persian-saffron-rice`, `/fa/recipes/persian-saffron-rice`).
The thin server component (`src/app/[locale]/recipes/[slug]/page.tsx`) imports
no SQL and no repository: it calls `loadRecipeDetailPage` from
`src/server/domain/recipes/detail-page.ts`, which composes
`RecipeDetailRepository` (`src/server/repositories/recipe-detail.repository.ts`)
with `buildRecipeViewModel` and `createIngredientListState`. Unknown,
unpublished, deleted or malformed slugs return `{ status: 'not-found' }` and the
page calls Next's `notFound()`.

The page renders the complete section 4.1 view-model: localized name,
description, cultural background, origin country/region, category, times,
difficulty, servings, per-serving nutrition, dietary flags, allergens, tags,
both independent rating dimensions (food and tutorial, each with average,
count and distribution), source attribution and the last-reviewed date, plus
per-locale SEO metadata (canonical URL, hreflang alternates, Open Graph,
Twitter and robots). The ingredient list uses the shared interactive
`IngredientList` composite (serving stepper, metric/imperial toggle,
density-aware conversion); method steps list durations, tips and safety notes.
`?servings=` (1–99) and `?units=metric|imperial` preselect the ingredient
state, which also scales the nutrition totals while keeping per-serving values
constant. The allergen warning block (`data-allergen-warning`) is rendered only
when the recipe or its ingredients declare at least one allergen.

`src/server/domain/recipes/detail-render.ts` produces the same markup as an
HTML fragment for rendered-output tests. Tests:
`test/recipe-detail-page.test.mjs` covers the repository aggregate, complete
English and Persian (RTL) view-models, not-found signals, serving scaling and
unit conversion, the conditional allergen block, both rating dimensions,
nutrition/steps/tags/attribution/last-reviewed output, HTML escaping and the
source scan guaranteeing the page issues no SQL.

## Interactive cooking mode (`/[locale]/cook/[recipeSlug]`)

The hands-free-styled cooking surface lives at `/[locale]/cook/<recipe-slug>`
for both locales (`/en/cook/ghormeh-sabzi`, `/fa/cook/ghormeh-sabzi`). The
server page (`src/app/[locale]/cook/[recipeSlug]/page.tsx`) loads the published,
localized recipe through `loadCookingRecipe` and renders the client component
`src/components/cooking/CookingMode.tsx`; unknown or unpublished slugs return
the framework 404.

The surface shows one step at a time with previous/next navigation, a
progress bar (`role="progressbar"`, `aria-valuenow` = position of the current
step out of the recipe), an ingredient checklist and a per-step timer with
start, pause, resume and reset. Timers tick once per second while running and
announce completion. Every action is a native `<button type="button">` with an
accessible name; checklist items are labelled native checkboxes; ArrowLeft and
ArrowRight move between steps when focus is not in a form field.

State lives in the pure session model `src/server/domain/cooking/session.ts`
(`cookingSessionReducer`, `createCookingSession`, `restoreCookingSession`).
Navigation clamps to the first and last step. Each change is persisted through
`src/server/domain/cooking/persistence.ts` (`createCookingSessionStore`) on top
of the PWA `OfflineStorageAdapter`, using the same
`cookella.offline.v1.cooking-session.*` keys as the offline storage, so a reload
(including offline) restores the step, checklist, timers and servings. The
service worker runtime-caches `/en|fa/cook/...` pages and the cooking assets.
No remote assets are used; styling is the same-origin
`public/styles/cooking-mode.css`.

`src/server/domain/cooking/render.ts` produces the same accessible markup as a
standalone HTML document for rendered-output tests. Tests:
`test/cooking-session.test.mjs` (navigation and clamping, checklist, timers,
restore, bilingual strings), `test/cooking-persistence.test.mjs` (write/restore
through a storage double across a simulated reload), `test/cooking-render.test.mjs`
(accessible names, native buttons/checkboxes, progress `aria-valuenow`, RTL
Persian output, source scan for remote URLs) and `test/cooking-recipe.test.mjs`
(localized loading from a freshly seeded database).

## PWA (installable web app + offline cooking mode)

```bash
npm run pwa:build     # same as `npm run build`
```

The build script (`scripts/build-pwa.mjs`) deterministically generates, with no
network access: locale-aware web manifests (`public/manifest.webmanifest`,
`public/manifest.en.webmanifest`, `public/manifest.fa.webmanifest`, with
locale-specific `start_url`, `lang` and `dir`), PNG app icons under
`public/icons/`, and a versioned service worker (`public/sw.js`) with an
embedded, same-origin-only precache list. Re-running the build with unchanged
inputs produces byte-identical files; the cache version is a SHA-256 digest of
the precache list and referenced assets.

The service worker precaches the app shell and `public/offline.html` (the
bilingual offline fallback page), runtime-caches saved recipe pages, recipe
data and cooking-mode assets, serves a network-first strategy for navigations
with cache and offline-page fallbacks, and deletes caches from previous
versions during activation.

Offline persistence lives in `src/server/pwa/offline-storage.ts`
(`OfflineStorageAdapter`): saved recipes and in-progress cooking sessions
(current step, completed steps, checked ingredients, timers, servings) are
stored as versioned JSON through a `localStorage`-compatible interface.
`public/scripts/cooking-mode.js` is the matching browser helper, and
`public/styles/pwa.css` / `public/styles/cooking-mode.css` use logical
properties so the offline UI works for both LTR English and RTL Persian.

## Backup and restore

Backup copies `data/cookella.db` to a timestamped, integrity-checked snapshot
in `data/backups/` (`cookella-<timestamp>.db`). It is a consistent single-file
snapshot (`VACUUM INTO`), so no `-wal`/`-shm` sidecars are needed.

```bash
npm run backup                              # uses data/cookella.db -> data/backups/
npm run backup -- --db data/cookella.db --dir /path/to/backups
```

Restore verifies the backup with `PRAGMA integrity_check` before touching the
live database, stages a copy beside the target, and atomically swaps it in.
A missing or corrupt backup fails with a typed error and leaves the live
database unchanged. Stop the app before restoring (open connections keep
pointing at the replaced file).

```bash
npm run restore -- data/backups/cookella-<timestamp>.db
npm run restore -- data/backups/cookella-<timestamp>.db --db data/cookella.db
```

Both scripts print a JSON report and exit non-zero on failure. They use only
local SQLite and filesystem APIs and make no network calls.

## Admin configuration, homepage modules, publication workflow and SEO

The admin/CMS backend lives in `src/server/domain/admin/`,
`src/server/domain/homepage/`, `src/server/domain/workflow/` and the
repositories under `src/server/repositories/`. Every administrative write is
permission-checked, validated, wrapped in a savepoint with an `audit_log`
entry (`audit.repository.ts`), and immediately visible to the next read — there
is no configuration or metadata cache to invalidate.

### Roles and permissions (`domain/admin/permissions.ts`)

| Role | config | homepage | seo | workflow | audit |
| --- | --- | --- | --- | --- | --- |
| `super_admin` | read/write | read/write | read/write | read/write | read |
| `content_admin` | read/write | read/write | read/write | read/write | read |
| `editor` | — | read/write | read/write | read/write | — |
| `moderator` | — | read | — | read/write | — |
| `translator` | — | read | read/write | read | — |
| `support`, `creator_manager` | — | read | read | — | — |
| `user`, `creator`, unknown roles | — | — | — | — | — |

Writes by an unauthorized role throw `AdminAuthorizationError` with code
`FORBIDDEN` before any SQL runs. The demo super admin is
`admin@cookella.example` / `CookellaAdmin!2026`; editor, moderator and
translator demo accounts are listed above.

### Server-side sessions and authorization guards (`domain/auth/session.ts`)

`src/server/domain/auth/session.ts` owns the `sessions` table from migration
0001 and is the shared entry point for pages and route handlers:

- **Login** — `login(db, { email, password })` verifies the stored scrypt hash
  with `verifyPasswordSync`, refuses inactive accounts, updates
  `users.last_login_at` and inserts one `sessions` row in the same transaction.
  Unknown e-mail and wrong password both return the generic
  `InvalidCredentialsError` (401).
- **Tokens** — 32 bytes from `randomBytes` encoded as 43 base64url characters
  (256 bits). Only the SHA-256 digest is stored in `sessions.token_hash`; the
  raw token is returned once. Tokens are not derived from user data.
- **Validation** — `validateSession(db, token)` / `validateSessionFromRequest`
  return `{ session, user }` or throw typed `SessionError` subclasses:
  `SessionMissingError`, `SessionTokenFormatError`, `SessionNotFoundError`,
  `SessionRevokedError`, `SessionExpiredError` (carries `expiresAt`) and
  `AccountDisabledError`, each with an HTTP `status`.
- **Rotation** — `rotateSession(db, token)` replaces the digest in place and
  extends expiry; the old token stops resolving immediately.
- **Logout** — `logout(db, token)` stamps `sessions.revoked_at` idempotently;
  any later validation fails with `SessionRevokedError`. `logoutAllForUser`
  revokes every session of one account.
- **Cookies** — `buildSessionCookie` emits
  `cookella_session=<token>; Max-Age=2592000; Path=/; Expires=…; HttpOnly;
  SameSite=Lax; Secure`; `buildClearSessionCookie` expires it, and
  `readSessionCookie` / `readSessionTokenFromRequest` read it back from a
  `Cookie` header, `Headers`, plain record or `Map`.
- **Guards** — `requireUser`, `requireRole`, `requireAdmin` and
  `requirePermission` (delegating to `domain/admin/permissions.ts`) throw
  `UnauthenticatedError` (401) or `ForbiddenError` (403). `requireOwnership`,
  `requireOwnershipOf` and `canAccessOwnedResource` restrict private resources
  to their owner (`OwnershipError`, code `OWNERSHIP_DENIED`, 403); public or
  shared resources open only with `{ allowPublic: true }`.

Tests: `test/auth-session.test.mjs`.

### Account flows — registration, login, logout and recovery

The account surface is built from four small layers:

- `domain/auth/accounts.ts` — framework-agnostic services:
  `registerAccount` (normalizes the e-mail, rejects duplicates with code
  `EMAIL_TAKEN` / HTTP 409, hashes with scrypt, creates the preferences row and
  first session atomically), `loginAccount` (delegates to `session.login`;
  unknown e-mail and wrong password both return the generic
  `INVALID_CREDENTIALS` / 401 without revealing which factor failed),
  `logoutAccount` (revokes the server-side session and returns the clearing
  cookie) and `requestPasswordRecovery` (writes one `local_outbox` record for
  an active account; unknown addresses are accepted identically and write
  nothing).
- `domain/auth/strings.ts` — the bilingual `en`/`fa` dictionary for the
  account pages and API. Every error code maps to a message key through
  `AUTH_ERROR_MESSAGE_KEYS`, and validation failures use field-specific keys
  (`auth.validation.*`). Error responses carry `code`, `messageKey`, the
  localized `message` and a `details.field` when applicable.
- `domain/auth/routes.ts` — `handleAuthRequest` handles `POST /auth/register`,
  `/auth/login`, `/auth/logout` and `/auth/recovery` (with optional `/en`,
  `/fa` and `/api` prefixes). It validates payloads (400 `VALIDATION_ERROR`),
  applies the shared `RateLimiter` (429 `RATE_LIMITED` with `Retry-After`),
  sets/clears the `cookella_session` cookie and returns JSON.
- `app/api/auth/[[...segments]]/route.ts` — thin Next.js transport adapter;
  `/[locale]/login`, `/[locale]/register` and `/[locale]/forgot-password`
  render the accessible account forms with `lang`/`dir` from the locale.

Tests: `test/auth-accounts.test.mjs`,
`test/auth-routes.test.mjs`.

### Runtime configuration (`repositories/admin-config.repository.ts`)

`AdminConfigRepository` reads and writes the `config` table (migration 0006)
with typed `string` / `number` / `boolean` / `json` values. Reads hit SQLite
every time, so `set(actor, { key, value })` takes effect on the very next
`get`, `getValue`, `readAccessRestrictions` or `readAiSettings` call in the
same process and across connections.

Seeded keys include:

- Access restrictions: `maintenance_mode`, `registration_enabled`,
  `submissions_enabled`, `guest_browsing_enabled`,
  `access_blocked_countries` (JSON array of ISO country codes) — surfaced by
  `readAccessRestrictions()`.
- AI limits and quotas: `ai_enabled`, `ai_free_daily_limit`,
  `ai_premium_daily_limit`, `ai_default_max_attempts` and one feature switch
  per capability (`ai_assistant_enabled`, `ai_recipe_generation_enabled`,
  `ai_substitution_enabled`, `ai_meal_planning_enabled`,
  `ai_image_recognition_enabled`) — surfaced by `readAiSettings()`.
- Existing site/billing/i18n keys such as `site_name`, `default_locale`,
  `base_currency`, `exchange_rates`, `recipe_validation_enabled` and
  `hreflang_enabled`.

Non-public configuration values are redacted from audit snapshots. Invalid
keys, types, values and categories raise `ConfigError`.

### Homepage modules and featured overrides

`HomepageRepository` manages the seeded `homepage_modules` table plus an owned
`homepage_module_items` table (created idempotently). Administrators can
`create`, `update` (bilingual titles/subtitles, position, active flag,
`starts_at`/`ends_at` scheduling window, JSON `config` such as `{ "limit": 4 }`),
`reorder`, and `setFeaturedItems` per module (ordered `recipe`, `country`,
`category` or `collection` references). Emptying the override list restores
the computed default selection.

`assembleHomepage(db, { locale, now })` in
`src/server/domain/homepage/assembly.ts` is the public homepage assembly: it
returns only active modules in configured `position` order, localizes titles
and items for `en` (`ltr`) or `fa` (`rtl`), resolves editorial overrides in
their exact order (`source: "override"`) or computes defaults per kind
(`hero`, `featured_cuisines`, `trending`, `new`, `seasonal`, `collections`,
`search_prompt`, `custom`), and includes the resolved homepage SEO metadata.
Overrides pointing at unpublished/deleted recipes or inactive taxonomy are
filtered out.

### Publication workflow (`domain/workflow/`, `repositories/workflow.repository.ts`)

The eight canonical states are `draft`, `submitted`, `under_review`,
`changes_requested`, `approved`, `published`, `rejected`, `archived` — the
same set enforced by the `submissions.status` and `recipes.status` CHECK
constraints. `WorkflowRepository` materializes them into the owned
`publication_workflow_states` table (one row per state, created idempotently).
Admins with `workflow.write` can edit bilingual labels/descriptions, position,
enabled flag and allowed next states, or reorder the states; they cannot add
states outside the submission workflow. `applyTransition(actor, submissionId,
targetState, { note })` enforces the stored graph and enabled flags, updates
the submission (status, `submitted_at`, `reviewed_at`, `published_at`,
`editor_notes`) and its linked recipe, and writes an audit entry in the same
savepoint.

### Moderator editorial actions (`domain/moderation/`, `repositories/editorial.repository.ts`, `repositories/notification.repository.ts`)

Moderators (and editors, content admins and super admins — anyone holding
`workflow.write`) act on user submissions through
`EditorialModerationService` or the HTTP API at `/api/moderation/...`:

| Action | Route (`POST`) | Legal source → target |
| --- | --- | --- |
| Assign reviewer | `/moderation/submissions/:id/assign-reviewer` `{ reviewerId, note? }` | `submitted → under_review` (or reassign while `under_review`) |
| Request changes | `/moderation/submissions/:id/request-changes` `{ reason }` | `under_review → changes_requested` |
| Approve | `/moderation/submissions/:id/approve` `{ note? }` | `under_review → approved` |
| Reject with reason | `/moderation/submissions/:id/reject` `{ reason }` | `submitted`/`under_review`/`approved → rejected` |
| Publish | `/moderation/submissions/:id/publish` `{ note? }` | `approved → published` |
| Archive | `/moderation/submissions/:id/archive` `{ note? }` | any non-archived state → `archived` |

Also available: `GET /moderation/submissions[?status=&limit=&offset=]`,
`GET /moderation/submissions/:id` (submission, latest assignment and full
assignment history), `GET /moderation/notifications` (the caller's own
localized inbox, any authenticated user) and
`POST /moderation/notifications/:id/read`.

Every action delegates the state change to
`WorkflowRepository.applyTransition`, so the admin-configured workflow graph
and enabled flags are enforced; an illegal edge returns HTTP 409 with
`{ "error": { "code": "ILLEGAL_TRANSITION", "details": { "workflowCode":
"INVALID_TRANSITION" | "STATE_DISABLED", "from": ..., "to": ... } } }` and
leaves the database untouched. Within one savepoint each successful action
updates the submission and its linked recipe, records reviewer assignments in
the append-only `submission_reviewer_assignments` table (reviewer,
`assigned_by` actor and `assigned_at` timestamp, mirrored to
`submissions.assigned_editor_id`), creates a localized `in_app` notification
for the submitter in their `preferred_language` (`en` or `fa`), and appends a
`moderation.<action>` entry to `audit_log` alongside the underlying
`workflow.transition` entry. Non-moderators, anonymous callers and roles
without `workflow.write` receive `AdminAuthorizationError` / HTTP 401 or 403
before any SQL runs. Error codes: 401 `UNAUTHORIZED`, 403 `FORBIDDEN`, 404
`NOT_FOUND`, 405 `METHOD_NOT_ALLOWED`, 409 `ILLEGAL_TRANSITION`, 422
`VALIDATION_ERROR`. The Next.js adapter lives at
`src/app/api/moderation/[[...segments]]/route.ts`.

Tests: `test/moderation-editorial-actions.test.mjs` covers every action's
legal transition and audit entry, unauthorized callers causing no state
change, English and Persian submitter notifications for every action,
reviewer assignment actor/timestamp history and typed 409 conflicts through
the API.

### SEO metadata (`repositories/seo.repository.ts`)

`SeoRepository` stores per-page-type, per-locale metadata in `seo_metadata`
(`entity_id = 0`): `titleTemplate`, `description`, `canonicalPath` (locale-
relative path template), `socialImage`, `ogTitle`, `ogDescription`,
`keywords` and `noindex` for the page types `homepage`, `recipe`, `country`,
`region`, `category`, `collection`, `static` and `tag` in `en` and `fa`.
Missing defaults are inserted on construction without overwriting seeded rows
(such as the seeded bilingual homepage metadata).

`resolveMetadata({ pageType, locale, variables, siteName, baseUrl })` renders
`{placeholder}` tokens and returns the resolved title, description, canonical
path and absolute URL, social image, Open Graph fields, robots directive and
hreflang alternates (`en`, `fa` and `x-default`) built from each locale's
canonical template — so changing one locale's template immediately changes the
cross-locale hreflang output. Canonical paths must be root-relative, and social
images must be root-relative paths or `http(s)` URLs (`javascript:` and `data:`
are rejected).

Tests: `test/admin-config.test.mjs`, `test/homepage-assembly.test.mjs`,
`test/publication-workflow.test.mjs` and `test/seo-metadata.test.mjs` cover
live config updates without restart, homepage ordering/featured overrides in
the assembly output, workflow states mirroring the submissions table and
transition enforcement, per-page-type/per-locale SEO storage and resolution,
audit logging, validation and forbidden-role rejection.

## Country and region discovery pages

Public discovery routes live under the `[locale]` segment:

- `/[locale]/countries` and `/[locale]/countries/[slug]`
- `/[locale]/regions` and `/[locale]/regions/[slug]`

Each page is a thin App Router server component. It opens the configured
SQLite file through `src/server/db/discovery-database.ts` (`COOKELLA_DB` or
`data/cookella.db`) and calls one of the page loaders in
`src/server/domain/discovery/country-region-pages.ts`:

- `loadCountriesPageData` / `loadRegionsPageData` — paginated index payloads
  with localized names, descriptions, region/country relations and published
  recipe counts.
- `loadCountryPageData` / `loadRegionPageData` — localized country or region
  payloads with cultural background (the localized description), related
  geographies (regions of a country, sibling regions, related countries) and a
  paginated recipe list carrying `total`, `totalPages`, `hasNextPage` and
  `hasPreviousPage`. Region lookup accepts `countrySlug` / `countryCode` to
  disambiguate region slugs shared across countries.

Unknown, blank, inactive or deleted slugs return `{ status: 'not-found' }`
(`isDiscoveryNotFound`), and the detail pages translate that signal into
Next's `notFound()` (HTTP 404) instead of rendering an empty page. All page
strings, including empty-state messages, come from
`src/server/domain/discovery/dictionary.ts` in both `en` and `fa`; the
`EmptyState` component (`src/components/discovery/EmptyState.tsx`) renders the
localized message and exposes its key as `data-message-key`. Discovery
components use CSS logical properties only so the Persian (`dir="rtl"`) layout
mirrors correctly.

The pages never import repositories or `node:sqlite` directly; the service
layer composes `TaxonomyRepository` and `RecipeDiscoveryRepository` (the only
module that queries recipes for these lists, always through parameterized
SQL). `test/country-region-pages.test.mjs` covers bilingual payloads, unknown
slug handling, pagination totals, empty-state rendering and the source-layer
invariants against the seeded sample catalogue.

## Shareable recipe search (`/[locale]/search`)

`src/app/[locale]/search/page.tsx` is a thin App Router server component that
renders the advanced recipe search in either locale. All filter state lives in
the URL query string, so a search can be bookmarked, shared or sent to someone
using the other language. The page opens the configured SQLite file through
`withDiscoveryDatabase` and calls `loadSearchPageData`
(`src/server/domain/search/search-page.ts`); it never issues SQL itself.

Query state is defined once in `src/server/domain/search/query-state.ts`:

- `parseQueryToFilters(input)` accepts a raw query string (with or without
  `?` or a full path), a `URLSearchParams`, or a Next.js `searchParams`
  record, and returns canonical `SearchFilters`. Unknown keys are ignored,
  malformed values fall back to defaults, repeated `diet` / `exclude`
  parameters are merged, and no input ever throws.
- `serializeFiltersToQuery(filters)` returns the canonical query string
  without `?`: defaults are omitted, list filters are sorted and
  comma-joined, and parameters are emitted in a fixed order.
  `parseQueryToFilters(serializeFiltersToQuery(f))` returns `f` for canonical
  filters and `serializeFiltersToQuery(parseQueryToFilters(q))` returns `q`.
- `buildSearchHref(locale, filters)` adds the `/en` or `/fa` prefix;
  `buildSearchPath(locale)` gives the bare page path.

| Parameter | Meaning |
| --- | --- |
| `q` | Free text matched against English and Persian names and descriptions |
| `ingredient` | Ingredient substring (English or Persian ingredient names) |
| `country`, `category` | Country / category slugs |
| `difficulty` | `easy`, `medium` or `hard` |
| `diet` | Comma-separated dietary flags; all must be present (`vegan`, `vegetarian`, `gluten-free`, `dairy-free`, `high-protein`) |
| `exclude` | Comma-separated allergens; none may be present (`milk`, `gluten`, `egg`, `nuts`, `soy`, `sesame`) |
| `minPrep`, `maxPrep`, `minCook`, `maxCook`, `minTime`, `maxTime` | Prep / cook / total time bounds in minutes |
| `minServings`, `maxServings` | Serving-count bounds |
| `minRating` | Minimum food rating, `0`–`5` (up to two decimals) |
| `minPopularity` | Minimum popularity score, `0`–`100` |
| `premium` | `free` or `premium` access filter |
| `sort` | `relevance` (default), `newest`, `rating`, `time`, `popularity` |
| `page`, `pageSize` | 1-based page (default 1) and page size (default 12, max 48) |

The query string is locale-independent: `serializeFiltersToQuery` takes no
locale, so `/en/search?q=rice&country=iran` and
`/fa/search?q=rice&country=iran` parse to the same filters and return the same
recipes (with names and labels rendered in the active language). The filter
panel (`src/components/search/FilterPanel.tsx`) is a plain GET form whose
input names are exactly the parameters above, so it works without client-side
JavaScript; `src/components/search/SearchPagination.tsx` renders the
pagination model with filter-preserving hrefs.

Supporting modules:

- `src/server/repositories/recipe-search.repository.ts` — parameterized
  search over published, non-deleted recipes. Free text and ingredient terms
  match both language columns; `LIKE` wildcards are escaped; dietary flags and
  allergens are checked with `json_each` over the recipe's JSON arrays; sort
  orders come from a fixed map; filters are built by `buildSearchWhere`.
- `src/server/domain/search/pagination.ts` — `buildPaginationModel` (clamped
  page, total pages, previous/next page numbers, windowed page numbers with
  ellipses, visible range), `buildSearchPagination` (same with locale-prefixed
  hrefs), and `buildTotalCountPayload` / `buildSearchTotalCountPayload`
  (localized "N recipes found" / "Showing X to Y of Z" display payloads,
  singular wording for one match, empty range for zero results).
- `src/server/domain/search/empty-state.ts` — `buildSearchEmptyState` returns
  the localized `EmptyStateModel` for zero matches, using `search.empty` for
  an unfiltered search and `search.emptyFiltered` when filters or keywords
  were applied.
- Search strings (`search.*`, `discovery.searchLink`) live in the shared en/fa
  dictionary; the discovery navigation links to `/[locale]/search`.

`test/search-query-state.test.mjs` covers the parser/serializer inverse,
malformed and unknown parameters, pagination and total-count payloads, locale
independence and empty-state payloads. `test/search-page.test.mjs` exercises
the seeded catalogue end to end: every filter type, multilingual matching,
sort orders, pagination slicing, localized payloads, draft/deleted exclusion,
LIKE escaping and source-layer invariants for the page.

## Deterministic discovery ranking

`src/server/domain/discovery/ranking.ts` is a pure, import-free domain module
that orders discovery shelves from plain recipe/cuisine records (no database
handle, no clock, no randomness, no input mutation). Each function returns
ranked entries `{ item, rank, score, breakdown }` and is empty-safe: empty,
null or malformed input yields an empty array.

- `rankPopular` — all-time engagement: `views * w.views + cooks * w.cooks +
  decayedRating * w.rating`.
- `rankTrending` — the same engagement terms multiplied by an exponential
  recency factor (`2^(-ageDays / halfLifeDays)`) when a `referenceDate` is
  supplied; without one the factor is neutral.
- `rankNewest` — `publishedAt` descending; recipes without a parseable publish
  date are skipped.
- `rankSeasonal` — recipes flagged `isSeasonal` or tagged `seasonal` whose
  optional `season` matches the current period derived from `referenceDate`
  (with northern/southern hemisphere support) or an explicit `period`;
  returns `[]` when no period can be determined.
- `rankFeaturedCuisines` — `baseScore * weight`, with weights keyed by cuisine
  slug, ISO code or id and a configurable `defaultWeight`.

Rating decay is a Bayesian average (`decayRating`): low vote counts are pulled
towards a prior mean so a single 5-star vote cannot outrank a consistently
rated recipe. Ties always break deterministically by recipe id or cuisine key.
`test/ranking.test.mjs` covers exact fixture scores and ordering, recency and
seasonal reference-date behavior, cuisine weight changes, limits, empty-state
safety and a source scan proving purity.

## SEO domain modules

`src/server/domain/seo/` holds pure, database-free builders used by page
renderers and route handlers (re-exported from `index.ts`):

- `metadata.ts` — `buildPageMetadata` produces a per-locale title and
  description (cleaned, description bounded to 160 code points by default),
  the self-referencing canonical URL, `en`/`fa`/`x-default` hreflang
  alternates (with optional localized slug overrides), robots directives,
  Open Graph and Twitter Card metadata, and pagination relations: page 1
  canonical has no `page` parameter, page N > 1 self-canonicals to `?page=N`,
  and `prev`/`next` point at the neighbouring canonical URLs while keeping
  filter query parameters. `renderHeadTags` flattens the result into
  `<title>`, `<meta>` and `<link>` descriptors.
- `jsonld.ts` — `buildRecipeJsonLd` emits a Schema.org `Recipe` with `name`,
  `image`, ISO 8601 `prepTime`/`cookTime`/`totalTime`, `recipeYield`,
  `recipeIngredient`, `recipeInstructions` (HowToStep list with positions),
  `aggregateRating` (AggregateRating, omitted when there are no reviews),
  `nutrition`, `suitableForDiet`, author and dates. `serializeJsonLd` escapes
  `<`, `>`, `&`, U+2028 and U+2029 so output is safe inside a `<script>` tag
  and still parses with `JSON.parse`. No video properties are ever emitted.
- `sitemap.ts` — `buildSitemapEntries` enumerates every locale-prefixed public
  URL for the static routes (`/`, `/recipes`, `/categories`, `/countries`,
  `/regions`) plus optional dynamic recipes, categories, countries, regions,
  tags, collections and extra paths, each with en/fa/x-default alternates,
  `YYYY-MM-DD` lastmod, changefreq and priority. Output is sorted, de-duplicated
  and independent of input order; `renderSitemapXml` / `buildSitemapXml` write
  sitemaps.org XML.
- `robots.ts` — `buildRobotsTxt` allows crawling (`Allow: /`), disallows only
  `/api/` and the per-locale admin/account/cookbook/shopping areas (never a
  blanket `Disallow: /`) and lists the absolute `Sitemap:` URL.

Tests: `test/seo-page-metadata.test.mjs`, `test/seo-recipe-jsonld.test.mjs`
and `test/seo-sitemap-robots.test.mjs` cover these builders (existing
`test/seo-metadata.test.mjs` covers admin-editable per-page-type metadata
stored in SQLite).


## Reviews, cooking-success reports and issue reports (`repositories/review.repository.ts`)

`ReviewRepository` owns three namespaced SQLite tables created idempotently on
construction (safe on a fresh database and alongside the versioned migrations):

- `recipe_reviews` — one written review per `(recipe_id, user_id)` enforced by a
  unique constraint. `upsertReview` creates the review or edits the existing row
  in place (same id and `created_at`, new `updated_at`); on update `title`,
  `rating` and `photoAttachmentId` keep their stored value when omitted and are
  cleared when `null`. Optional 1-5 `rating`, optional `title`, required `body`,
  language `en`/`fa`, moderation `status`
  (`pending`/`published`/`hidden`/`removed`) and a nullable
  `photo_attachment_id` reference column (attachment metadata is stored by the
  upload-safety repository; a review never requires a photo).
- `cooking_success_reports` — outcome reports (`success`/`partial`/`failed`)
  with optional `notes`. `countCookingSuccessReports` and
  `getRecipeFeedbackSummary` report outcome counts separately from review
  ratings; adding a success report never changes `reviewCount`, `ratingCount`
  or `averageRating`.
- `moderation_reports` — moderation report items (`target_type` recipe, review,
  comment, submission, user or collection; reason `wrong_instructions`,
  `missing_ingredient`, `spam`, `abuse`, `copyright`, `safety`,
  `inaccurate_allergen` or `other`; status
  `open`/`reviewing`/`resolved`/`dismissed`). `reportRecipeIssue` files an item
  with `targetType: 'recipe'`, `targetId: recipeId` and the given issue reason;
  `listReports` is the moderator queue with filters and pagination and
  `updateReportStatus` records resolution notes and timestamps.

Limits are exported constants (`MAX_REVIEW_BODY_LENGTH` 4000,
`MAX_REVIEW_TITLE_LENGTH` 120, `MAX_SUCCESS_NOTE_LENGTH` 1000,
`MAX_REPORT_DETAILS_LENGTH` 2000) and violations raise a typed
`ReviewError` (`BODY_TOO_LONG`, `TITLE_TOO_LONG`, `NOTE_TOO_LONG`,
`DETAILS_TOO_LONG`, plus `INVALID_INPUT`, `INVALID_RATING`,
`INVALID_LANGUAGE`, `INVALID_OUTCOME`, `INVALID_REASON`,
`INVALID_TARGET_TYPE`, `INVALID_REVIEW_STATUS`, `INVALID_REPORT_STATUS` and
`*_NOT_FOUND`). Tests: `test/review.repository.test.mjs`.

## Unified reporting and moderation queue (`repositories/report.repository.ts`, `domain/moderation/report-queue.ts`, `domain/moderation/report-routes.ts`)

`ReportRepository` and `ReportModerationService` implement the canonical
`reports` table from migration 0003 (extended idempotently with `severity`,
`report_count`, `resolution_action`, `escalated` and `updated_at` columns) and
a `moderation_hidden_content` marker table:

- Any signed-in user files a report with `targetType` (`recipe`, `review`,
  `comment`, `submission`, `user`, `collection`), `targetId`, `reason`
  (`safety`, `inaccurate_allergen`, `abuse`, `copyright`,
  `wrong_instructions`, `missing_ingredient`, `spam`, `other`) and optional
  `details`. Severity is derived from the reason (`safety` → critical,
  allergen/abuse/copyright → high, instruction/ingredient issues → medium,
  spam/other → low).
- A second report by the same reporter on the same target collapses into the
  existing row: same id, `reportCount` incremented, severity raised to the
  higher of the two, original detail/time kept, and a terminal
  (resolved/dismissed) row reopened to `open`.
- `listQueue` returns active reports (`open` + `reviewing`) ordered by severity
  (critical first) then age (oldest first). Filters: `status` (`active`,
  `open`, `reviewing`, `resolved`, `dismissed`, `all`), `targetType`,
  `targetId`, `reason`, `severity`, `minSeverity`, `reporterId`, `escalated`,
  `limit` (max 200) and `offset`.
- `ReportModerationService.resolve` requires `workflow.write` (moderator,
  editor, content_admin, super_admin) and supports four actions inside one
  savepoint: `dismiss` (status `dismissed`), `hide_content` (hides the target,
  status `resolved`), `warn_user` (warns the target's author, status
  `resolved`) and `escalate` (status `reviewing`, severity `critical`,
  `escalated = true`, stays in the active queue). Each action writes an
  `audit_log` entry (`report.<action>`) and a localized `moderation_outcome`
  notification to the reporter; `warn_user` also notifies the content author.
  Terminal reports cannot be resolved again (`REPORT_ALREADY_RESOLVED`).
- Hiding records the marker and updates the canonical row so existing public
  queries stop returning it: recipe `archived` + `deleted_at`, review `hidden`,
  comment tombstoned, submission `archived`, user `suspended`, collection
  private. `listPublicContent` excludes hidden rows while
  `listContentForModerators`/`isHiddenFromPublic` keep them visible and
  flagged for moderators.

HTTP routes (through the existing moderation handler): `POST /moderation/reports`
(any signed-in user), `GET /moderation/reports` and `GET /moderation/reports/:id`
(moderators), `POST /moderation/reports/:id/resolve` with `{ action, note? }`.
Errors map to 401/403/404/405/409/422 with the typed `ReportError` code.
Tests: `test/report-moderation-queue.test.mjs`.
