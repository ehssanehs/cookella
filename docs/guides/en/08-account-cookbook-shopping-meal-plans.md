# Cookella — Account, Cookbook, Shopping Lists and Meal Plans

> **Update (commit `2dc55c0` on `orchestrator/run-3qj038s6`):** the delivery blockers described in this guide are fixed — `npm test` 718/718, `npx tsc --noEmit` 0 errors, `npm run build` runs the PWA step and `next build`, and a smoke run returns 200 for `/en`, `/fa`, `/en/countries`, `/fa/categories`, `/en/search`, `/en/recipes/ghormeh-sabzi`, `/robots.txt`, `/sitemap.xml` with `<html lang="fa" dir="rtl">`. Where a section below still calls a P0 gap open, read it as the finding that has since been closed; the full list and the remaining gaps are in `00-qa-code-review.md` → *Resolution status*.


End-user guide for signing in, managing preferences and consent, and using the
personal cookbook, shopping lists and meal plans.

All paths are relative to the repository root. Inspected tree: branch
`orchestrator/run-3qj038s6` of `ehssanehs/cookella` (PR #1). Requirement
references (`PRD §x`) point to `docs/COOKELLA-PRODUCT-REQUIREMENTS.md`.

---

## 0. Current status (read this first)

- **Tests:** 715 tests, 714 pass, 1 fail. The failing test expects
  `public/icons/icon-192.png`, which is not in the published PR.
- **`npx next build` fails:** there is no `src/app/layout.tsx` root layout, so no
  page can be built or served yet. **`npx tsc --noEmit` reports 270 errors.**
- **UI pages that exist:** `/[locale]/login`, `/[locale]/register`,
  `/[locale]/forgot-password`, plus discovery, search, recipe detail and cooking
  mode.
- **No page exists yet for:** preferences/profile, cookbook, shopping lists,
  meal plans. They are reachable only through their domain modules and, where
  noted below, through the API.
- **API reality:** cookbook and shopping lists have real HTTP route handlers
  (`/api/cookbook/**`, `/api/shopping/**`). **Preferences and meal plans have no
  API route at all** — they are library-only code.
- **194 `.npm/_cacache` files** were committed into the PR.
- **AI is deterministic and offline** (no external LLM); billing uses a local
  offline payment provider plus coupons; **AI-generated cooking videos are out of
  scope**.

---

## 1. Registration, login, logout and password recovery

Code: `src/server/domain/auth/{accounts,passwords,session,tokens,routes,strings}.ts`,
transport adapter `src/app/api/auth/[[...segments]]/route.ts`.

### 1.1 How it works

| Action | Service | HTTP | Result |
| --- | --- | --- | --- |
| Register | `registerAccount` | 201 | account + preferences row + first session, in one transaction |
| Log in | `loginAccount` → `session.login` | 200 | new session row, `users.last_login_at` updated |
| Log out | `logoutAccount` → `session.logout` | 200 | session revoked, cookie cleared |
| Request recovery code | `requestPasswordRecovery` | 200 | recovery token + one `local_outbox` row (active accounts only) |

Rules that apply to every request:

- **Email** is normalised with `trim()` + `toLowerCase()`, must be ≤ 320
  characters, must match `^[^\s@\r\n]+@[^\s@\r\n]+\.[^\s@\r\n]+$` and may not
  contain control characters.
- **Password** must be **at least 8 characters** on registration and at most
  **1024 UTF-8 bytes**. Login applies the length caps but *not* the minimum, so
  existing short passwords still work.
- **Display name** is required (the route comment calls it optional, but
  `validateRegistrationInput` rejects a missing/blank value), trimmed, ≤ 100
  characters, no control characters.
- **Preferred language** is `en` or `fa`; anything else is a validation error.
  Default `en`.
- A duplicate email returns **409 `EMAIL_TAKEN`** (checked inside the write
  transaction as well, so two concurrent registrations cannot both win).
- Unknown email and wrong password both return the **single generic
  401 `INVALID_CREDENTIALS`** — account existence is never disclosed. For an
  unknown address the login path still runs a scrypt verification against a
  dummy hash so response timing does not leak either.
- Disabled accounts (`users.status <> 'active'`) get **403 `ACCOUNT_DISABLED`**
  after a correct password.
- The request body is capped at **16 KB**; malformed or oversized JSON is
  `400 VALIDATION_ERROR`.

### 1.2 Endpoints

All four are `POST` only. Any other method → `405 METHOD_NOT_ALLOWED` with an
`allow: POST` header. Unknown sub-path → `404 NOT_FOUND`.

```
POST /api/auth/register
  { "email": "cook@example.com", "password": "●", "displayName": "Sara",
    "preferredLanguage": "fa" }

POST /api/auth/login
  { "email": "cook@example.com", "password": "●" }

POST /api/auth/logout          (no body; reads the cookie)

POST /api/auth/recovery
  { "email": "cook@example.com" }
```

Success bodies:

```json
{ "ok": true,
  "user": { "id": 7, "email": "...", "displayName": "Sara",
            "role": "user", "status": "active", "preferredLanguage": "fa" },
  "session": { "id": 12, "userId": 7, "createdAt": "...", "expiresAt": "..." },
  "messageKey": "auth.register.success", "message": "..." }
```

Logout returns `{ ok, revoked, messageKey, message }`. Recovery returns
`{ ok, messageKey, message }` and nothing else — the internal outbox marker is
never serialised.

Failure envelope:

```json
{ "ok": false,
  "error": { "code": "VALIDATION_ERROR", "messageKey": "auth.validation.passwordTooShort",
             "message": "...", "details": { "field": "password", "errors": [ ... ] } } }
```

Error codes and statuses: `VALIDATION_ERROR` 400, `EMAIL_TAKEN` 409,
`INVALID_CREDENTIALS` 401, `ACCOUNT_DISABLED` 403, `RATE_LIMITED` 429,
`NOT_FOUND` 404, `METHOD_NOT_ALLOWED` 405, `INTERNAL_ERROR` 500.

The message text is localised (`en` / `fa`) from the request `Accept-Language`,
an explicit `?locale=fa`, or the body `locale` field, in that order.

### 1.3 Session cookie

- Name: `cookella_session`; value: 43-character base64url token (256 bits from
  `randomBytes`).
- Attributes emitted by `buildSessionCookie`: `Max-Age=2592000` (30 days),
  `Path=/`, `Expires=<now + Max-Age>`, `HttpOnly`, `SameSite=Lax`, `Secure`.
- Only the SHA-256 digest is stored (`sessions.token_hash`); the raw token is
  returned exactly once, in the `Set-Cookie` header.
- Default session lifetime is **30 days**; the accepted maximum is 366 days.
- Logout answers with the same attributes, `Max-Age=0` and an expiry in the
  past. It is idempotent and non-enumerating: an unknown or malformed token
  still returns 200 with `revoked: false`.
- `Secure` is on by default. Local HTTP development works on `localhost`
  (browsers treat it as a secure context), but a plain-HTTP custom hostname will
  not persist the cookie.
- `rotateSession` / `logoutAllForUser` exist in the session module but are not
  exposed over HTTP.

### 1.4 Password recovery — what really happens

1. `POST /api/auth/recovery` with an email always returns the same 200 body,
   whether or not the account exists.
2. For an **active** account, one single-use token is created with a **1-hour**
   lifetime (`DEFAULT_TOKEN_TTL_SECONDS.password_recovery = 3600`; account
   verification tokens default to 24 hours). Only its SHA-256 digest is stored in
   `auth_tokens`.
3. A matching row is written to `local_outbox` whose `body` contains the raw
   code and its expiry text. Unknown, disabled or already-pending addresses
   write nothing.
4. **No email is sent** — there is no SMTP integration; `local_outbox` *is* the
   delivery mechanism today.

> **Gap:** there is no HTTP endpoint (or page) that consumes the recovery code
> and sets a new password. `completePasswordReset` in `domain/auth/tokens.ts`
> implements it (consumes the token, applies the password, revokes sessions with
> reason `password_reset`), but nothing calls it. Until that route lands, an
> operator has to reset a password through the domain function or re-seed.

### 1.5 Rate limiting

`src/server/domain/security/rate-limit.ts` — token buckets, one limiter instance
per process (in-memory).

| Endpoint | Per client | Per account |
| --- | --- | --- |
| `login` (also used by recovery) | 10 per minute | 5 per 5 minutes |
| `registration` | 5 per 10 minutes | 3 per hour |
| `submission` | 5 per 10 minutes | 3 per hour |
| `comment` | 20 per minute | 10 per minute |
| `ai` | 10 per minute | 5 per 10 minutes |

- `client` is derived from `X-Forwarded-For` (first hop), then `X-Real-IP`,
  else the literal `unknown-client`; `account` is the lowercased email.
- Exceeding a bucket returns **429 `RATE_LIMITED`** with `Retry-After` plus
  `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset` headers.
- Only auth enforces the limiter today. `submission`, `comment` and `ai` buckets
  are defined and tested but no route charges them yet (see guide 09).
- Because counters are in-process, a restart clears them and multiple instances
  do not share them.

### 1.6 Walkthrough

```bash
# 1. Create an account (cookie written to jar)
curl -sS -c cookies.txt -X POST http://localhost:3000/api/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"cook@example.com","password":"CorrectHorse1","displayName":"Sara","preferredLanguage":"en"}'

# 2. Log in later
curl -sS -c cookies.txt -X POST http://localhost:3000/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"cook@example.com","password":"CorrectHorse1"}'

# 3. Confirm the cookie
grep cookella_session cookies.txt

# 4. Log out (server-side revocation + clearing cookie)
curl -sS -b cookies.txt -c cookies.txt -X POST http://localhost:3000/api/auth/logout
```

Seeded demo accounts (password `CookellaDemo!2026`, admin
`CookellaAdmin!2026`) — `demo@cookella.example` (user),
`chef@cookella.example` (creator), `moderator@cookella.example`,
`editor@cookella.example`, `translator@cookella.example`,
`admin@cookella.example` (super admin).

### 1.7 UI status

`/[locale]/login`, `/[locale]/register` and `/[locale]/forgot-password` exist and
render `src/components/auth/AuthForm.tsx` (a `'use client'` component) inside
`AuthShell`, with `lang`/`dir` taken from the locale. The register form sets the
HTML `minlength="8"` on the password input. The pages themselves cannot render
until the missing root layout is added (see §0).

---

## 2. Preferences and privacy consent

Code: `src/server/domain/preferences/preferences-service.ts`. Tables:
`user_preferences`, `consents` (migration 0001).

**API/UI status: no route, no page.** Everything below is the service's contract;
it is exercised by `test/preferences-service.test.mjs` only.

### 2.1 Fields

| Field | Type | Rules |
| --- | --- | --- |
| `preferredLanguage` | `en` \| `fa` | also synced to `users.preferred_language` |
| `measurementUnits` | `metric` \| `imperial` | |
| `dietaryPreferences` | string list | ≤ 50 items, each trimmed ≤ 80 chars, duplicates dropped |
| `allergensExcluded` | string list | same list rules |
| `skillLevel` | `beginner` \| `intermediate` \| `advanced` | |
| `favouriteCuisines` | string list | same list rules |
| `preferredDurationMinutes` | integer or `null` | 1…1440 |
| `notificationPreferences` | object of booleans | ≤ 30 keys, key pattern `^[A-Za-z][A-Za-z0-9_.-]*$`, ≤ 64 chars |
| `marketingConsent` | boolean | opt-in only, never inferred |
| `privacyNoticeAccepted` | boolean | required on save (see below) |
| `policyVersion` | string | default `"1"`, ≤ 32 chars |

Consent kinds: `terms`, `privacy`, `marketing`, `analytics`, `cookies`.

### 2.2 Consent rules

- `updatePreferences` **requires** `privacyNoticeAccepted: true` on the first
  save, or any save after privacy consent was revoked. With no active privacy
  consent and no explicit `true`, it throws `ConsentRequiredError`
  (code `CONSENT_REQUIRED`, HTTP 400, `field: "privacyNoticeAccepted"`).
- Passing `privacyNoticeAccepted: false` revokes any active privacy consent and
  then throws the same error — saving preferences is never possible without
  consent.
- Registration does **not** record consent. The first preferences save is the
  consent point.
- `marketingConsent: true` writes a `marketing` consent grant at the supplied
  policy version; `false` revokes it and records an explicit opt-out row in the
  consent history. It is never derived from privacy acceptance.
- `getPreferences` returns `{ preferences, activeConsents, consentHistory }` and
  creates the preferences row on demand if it is missing.
- Every grant/revocation is an append-only row in `consents` with
  `granted`, `policy_version`, `granted_at`, `revoked_at`.

### 2.3 Example (server-side)

```ts
import { updatePreferences, getPreferences } from './src/server/domain/preferences/preferences-service.ts';

updatePreferences(db, 7, {
  preferredLanguage: 'fa',
  measurementUnits: 'metric',
  allergensExcluded: ['peanut', 'shellfish'],
  skillLevel: 'beginner',
  preferredDurationMinutes: 30,
  privacyNoticeAccepted: true,
});

const snapshot = getPreferences(db, 7);
```

---

## 3. Personal cookbook

Code: `src/server/domain/cookbook/{routes,surface,export,print,sorting,strings}.ts`,
repository `src/server/repositories/cookbook.repository.ts`. Every route needs a
valid `cookella_session`; without one you get
`401 { "error": { "code": "UNAUTHORIZED" } }` (plus
`WWW-Authenticate: Cookie realm="cookbook"`).

**UI status: API-only, no page yet.**

### 3.1 What it holds

| Bucket | Notes |
| --- | --- |
| Favourites | one row per (user, recipe); sorted `recently_added` (default), `alphabetical` or `rating` |
| Collections | name, optional description, visibility `private` (default) or `shared`; ordered items; reorder |
| Private notes | one note per (user, recipe); never visible to anyone else, not even in exports of other users |
| Cooking history | each "I cooked this" event with date, servings, personal rating 1–5, optional note |
| Saved AI recipes | generated recipes kept from the AI flow, keyed by `generationJobId` |
| Export / print | JSON, Markdown or a self-contained printable HTML document |

### 3.2 Endpoints

Prefix with `/en` or `/fa` inside the handler; the Next adapter always calls it
with the bare `/cookbook` path, so responses from `/api/...` use the English
dictionary.

| Method | Path | Body | Purpose |
| --- | --- | --- | --- |
| GET | `/cookbook` | — | overview: sorted favourites, collections, notes, history, saved AI |
| GET | `/cookbook/favorites?sort=recently_added\|alphabetical\|rating` | — | favourites |
| POST | `/cookbook/favorites` | `{ recipeId }` | add favourite (201) |
| GET | `/cookbook/favorites/:recipeId` | — | one favourite |
| DELETE | `/cookbook/favorites/:recipeId` | — | remove favourite |
| GET | `/cookbook/collections` | — | collections with ordered items |
| POST | `/cookbook/collections` | `{ name, description?, visibility? }` | create (201) |
| GET | `/cookbook/collections/:id` | — | detail |
| PATCH/PUT | `/cookbook/collections/:id` | `{ name?, description?, visibility? }` | edit |
| DELETE | `/cookbook/collections/:id` | — | delete |
| POST | `/cookbook/collections/:id/items` | `{ recipeId, position? }` | add recipe (201) |
| DELETE | `/cookbook/collections/:id/items/:recipeId` | — | remove recipe |
| PUT | `/cookbook/collections/:id/order` | `{ recipeIds: [...] }` | reorder |
| GET | `/cookbook/notes` | — | all my notes |
| GET | `/cookbook/notes/:recipeId` | — | one note |
| PUT/POST | `/cookbook/notes/:recipeId` | `{ body }` | set note |
| DELETE | `/cookbook/notes/:recipeId` | — | delete note |
| GET | `/cookbook/history` | — | cooking history |
| POST | `/cookbook/history` | `{ recipeId, personalRating?, servings?, notes?, cookedAt? }` | mark cooked (201) |
| DELETE | `/cookbook/history/:entryId` | — | remove an entry |
| GET | `/cookbook/saved-ai` (also `ai-recipes`) | — | saved AI recipes |
| POST | `/cookbook/saved-ai` | `{ generationJobId, title, recipeId?, locale?, snapshot? }` | save (201, idempotent per job) |
| DELETE | `/cookbook/saved-ai/:id` | — | delete |
| GET | `/cookbook/export?format=json\|markdown` | — | attachment download |
| GET | `/cookbook/print` | — | printable HTML view |

Sorting aliases accepted on read: `title`/`name`/`a-z` → `alphabetical`,
`recent`/`newest`/`added` → `recently_added`, `top`/`highest_rated` → `rating`.
Any other value → `400 INVALID_SORT`.

### 3.3 Validation you will hit

- Collection `name` — required, trimmed, **≤ 200 characters** (`400 INVALID_INPUT`).
- Collection `visibility` — exactly `private` or `shared`; default `private`.
- `position` — integer `0…max`; out of range → `INVALID_POSITION`.
- Reorder — `recipeIds` must be an array covering the collection's items;
  otherwise `INVALID_REORDER`.
- Note `body` — required, non-empty, **≤ 20 000 characters**.
- `personalRating` — integer **1–5**; wrong type → `INVALID_RATING`.
- `servings` — positive number.
- `cookedAt` — any string `new Date()` can parse; otherwise `INVALID_INPUT`.
- Saved AI recipe — `generationJobId` and `title` required (`title` follows the
  200-character rule); a second save for the same job returns the existing row.
- Unknown recipe ids in favourites/collections are not verified against the
  recipe catalogue (the repository stores the reference as given).
- Status codes: `400` invalid input, `404` unknown collection/route, `405`
  wrong method, `409` other conflict, `401` not signed in.

### 3.4 Export and print

- `GET /cookbook/export?format=json` → `cookella-cookbook.json`,
  `content-type: application/json`.
- `GET /cookbook/export?format=markdown` → `cookella-cookbook.md`,
  `text/markdown`. Unknown format → `400 INVALID_FORMAT`.
- Both are sent as attachments with `cache-control: no-store` and
  `x-content-type-options: nosniff`. Export rows are re-checked against the
  requesting user, so another user's notes can never leak into a document.
- `GET /cookbook/print` returns one self-contained HTML page: inline styles only,
  no links, buttons, inputs, forms or scripts, no external assets, HTML-escaped
  text, `lang`/`dir` from the locale (`fa` → `rtl`). Guarded by
  `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`.

### 3.5 Walkthrough

```bash
# overview
curl -sS -b cookies.txt http://localhost:3000/api/cookbook

# favourite a recipe, then list favourites alphabetically
curl -sS -b cookies.txt -X POST http://localhost:3000/api/cookbook/favorites \
  -H 'content-type: application/json' -d '{"recipeId":"ghormeh-sabzi"}'
curl -sS -b cookies.txt 'http://localhost:3000/api/cookbook/favorites?sort=alphabetical'

# create a private collection and put two recipes in it
curl -sS -b cookies.txt -X POST http://localhost:3000/api/cookbook/collections \
  -H 'content-type: application/json' -d '{"name":"Weeknight","description":"Under 30 minutes"}'
curl -sS -b cookies.txt -X POST http://localhost:3000/api/cookbook/collections/COLLECTION_ID/items \
  -H 'content-type: application/json' -d '{"recipeId":"ghormeh-sabzi"}'

# private note
curl -sS -b cookies.txt -X PUT http://localhost:3000/api/cookbook/notes/ghormeh-sabzi \
  -H 'content-type: application/json' -d '{"body":"Use less lime."}'

# mark cooked with a personal rating
curl -sS -b cookies.txt -X POST http://localhost:3000/api/cookbook/history \
  -H 'content-type: application/json' \
  -d '{"recipeId":"ghormeh-sabzi","personalRating":5,"servings":4,"notes":"Tasty"}'

# export and print
curl -sS -b cookies.txt -o cookbook.md 'http://localhost:3000/api/cookbook/export?format=markdown'
curl -sS -b cookies.txt http://localhost:3000/api/cookbook/print -o cookbook.html
```

---

## 4. Shopping lists

Code: `src/server/domain/shopping/{routes,render,strings}.ts`, repository
`src/server/repositories/shopping.repository.ts`, tables
`user_shopping_lists` / `user_shopping_list_items`.

**UI status: API-only, no page. A read-only accessible HTML view is available at
`GET /api/shopping-lists/:id?format=html`.**

### 4.1 How it works

- Lists hold `title`, `status` (`active` | `completed` | `archived`),
  `sourceType` (`manual` | `recipe` | `recipes` | `meal_plan`),
  `sourceRecipeIds`, `servingsMultiplier`.
- **Adding a recipe** (`POST /shopping-lists/:id/recipes`, `{ recipeId, servings? }`)
  reads the recipe's structured ingredients, deletes any lines previously added
  for that same recipe in this list, then re-adds them **scaled** from the
  recipe's base serving count to `servings` (default = the recipe's base). Lines
  remember `recipeId` and `ingredientKey` for provenance.
- **Combining recipes** is just adding several recipes to the same list. There
  is no separate "combine" endpoint, and no separate multiplier argument: scaling
  is expressed per add through `servings`.
- **Manual items** (`POST /shopping-lists/:id/items`) take free text:
  `name` (required), `quantity` (≥ 0, default 0), `unit` (default `g`),
  `category` (default `other`).
- **Duplicate-free aggregation:** the aggregated view merges lines whose
  normalised name (case/whitespace-folded), canonical unit, category **and**
  purchased state all match, summing quantities. So `500 g` + `0.5 kg` of the
  same item collapse into one line, while a purchased line never absorbs an
  unpurchased one. Quantities are rounded to 6 decimals.
- **Grouping** follows the fixed grocery order: `produce`, `protein`, `seafood`,
  `dairy`, `grains`, `bakery`, `pantry`, `spices`, `condiments`, `frozen`,
  `beverages`, `other`.
- **Marking purchased** (`PATCH .../items/:itemId` with `{ purchased: boolean }`)
  sets or clears `purchased_at`. `clear-purchased` deletes only purchased lines.
- Every query is scoped by the owning user id; another user's list id reads as
  `404 LIST_NOT_FOUND` and cannot be mutated.

### 4.2 Endpoints

| Method | Path | Body | Purpose |
| --- | --- | --- | --- |
| GET | `/shopping-lists` | — | my lists |
| POST | `/shopping-lists` | `{ title, sourceType?, servingsMultiplier? }` | create (201) |
| GET | `/shopping-lists/:id` | — | aggregated view (JSON, or HTML with `?format=html`) |
| PATCH | `/shopping-lists/:id` | `{ title?, status? }` | rename / change status |
| DELETE | `/shopping-lists/:id` | — | delete |
| POST | `/shopping-lists/:id/recipes` | `{ recipeId, servings? }` | add a recipe (201) |
| GET | `/shopping-lists/:id/items` | — | raw stored lines |
| POST | `/shopping-lists/:id/items` | `{ name, quantity?, unit?, category? }` | manual item (201) |
| PATCH | `/shopping-lists/:id/items/:itemId` | `{ purchased }` | mark purchased / unpurchased |
| DELETE | `/shopping-lists/:id/items/:itemId` | — | remove a line |
| POST | `/shopping-lists/:id/clear-purchased` | — | delete purchased lines only |
| POST | `/shopping-lists/from-meal-plan` | `{ plan, from?, to?, title? }` | build a list from a meal plan (201) |

The aggregated view response is `{ list, items, groups, totals }`. The
`?format=html` rendering (or `Accept: text/html`) returns a standalone page with
`<html lang dir>` from the locale, one `<section aria-labelledby>` per category
with its own `<h2 id>`, and a `<label for>`/checkbox pair per line.

### 4.3 Validation

- `title` required, non-empty, **≤ 160 characters**; renaming uses the same rule.
- `status` must be `active`, `completed` or `archived`.
- `quantity` must be a finite number ≥ 0; `servings` must be > 0.
- `purchased` must be a boolean, otherwise `400 INVALID_INPUT`.
- Unknown recipe → `404 RECIPE_NOT_FOUND`; a recipe without a positive base
  serving count → `422 INVALID_RECIPE`; unknown list/item → `404`.
- Ownership violations are indistinguishable from "not found" (404).
- Anonymous requests → `401 UNAUTHORIZED`.

### 4.4 Walkthrough

```bash
# create a list
curl -sS -b cookies.txt -X POST http://localhost:3000/api/shopping-lists \
  -H 'content-type: application/json' -d '{"title":"Weekend shop"}'

# add two recipes (combination) scaled to different serving counts
curl -sS -b cookies.txt -X POST http://localhost:3000/api/shopping-lists/LIST_ID/recipes \
  -H 'content-type: application/json' -d '{"recipeId":"ghormeh-sabzi","servings":6}'
curl -sS -b cookies.txt -X POST http://localhost:3000/api/shopping-lists/LIST_ID/recipes \
  -H 'content-type: application/json' -d '{"recipeId":"tahchin","servings":4}'

# add a manual line, then read the merged/grouped view
curl -sS -b cookies.txt -X POST http://localhost:3000/api/shopping-lists/LIST_ID/items \
  -H 'content-type: application/json' -d '{"name":"bread","quantity":2,"unit":"piece","category":"bakery"}'
curl -sS -b cookies.txt http://localhost:3000/api/shopping-lists/LIST_ID

# accessible HTML view
curl -sS -b cookies.txt 'http://localhost:3000/api/shopping-lists/LIST_ID?format=html'

# tick an item off, then remove the ticked ones
curl -sS -b cookies.txt -X PATCH http://localhost:3000/api/shopping-lists/LIST_ID/items/ITEM_ID \
  -H 'content-type: application/json' -d '{"purchased":true}'
curl -sS -b cookies.txt -X POST http://localhost:3000/api/shopping-lists/LIST_ID/clear-purchased
```

---

## 5. Meal plans

Code: `src/server/domain/meal-plans/{plan,shopping-list,index}.ts`.

**Status: domain module only — no database table, no repository, no API route,
no page.** A meal plan is a JSON payload you build and pass in; the only thing
that persists is the shopping list generated from it.

### 5.1 The plan model

```ts
{
  title: "Week 1",              // required
  startDate: "2026-01-05",      // YYYY-MM-DD
  endDate:   "2026-01-11",      // inclusive
  householdSize: 4,             // optional
  locale: "en",                 // optional, en | fa
  entries: [
    { date: "2026-01-05", mealType: "dinner", recipeId: "ghormeh-sabzi", servings: 4,
      title: "Ghormeh Sabzi", notes: "double the herbs" }
  ]
}
```

- `mealType` ∈ `breakfast`, `brunch`, `lunch`, `dinner`, `supper`, `snack`
  (case-insensitive on input, normalised).
- Dates are strict calendar days: `2026-02-30` is rejected
  (`MealPlanError` code `INVALID_DATE`).
- `from`/`to` selection is inclusive; `from` after `to` → `INVALID_RANGE`; a
  range longer than **366 days** → `INVALID_RANGE`.
- `servings` must be a positive number per entry; a missing `recipeId` is
  `INVALID_PLAN`.
- Invalid plan shapes raise `MealPlanError` with codes `INVALID_PLAN`,
  `INVALID_DATE`, `INVALID_RANGE` — mapped to HTTP 400 `INVALID_INPUT` by the
  shopping route.

### 5.2 Generating a shopping list from a plan

```
POST /api/shopping-lists/from-meal-plan
{ "plan": { ...as above... }, "from": "2026-01-05", "to": "2026-01-07",
  "title": "Shopping for week 1" }
```

Behaviour:

1. Only entries inside `[from, to]` are selected (defaults: the plan's own
   range). Entries outside it are reported as excluded.
2. Servings are **summed per recipe** across the range, so a recipe cooked on
   three days is added once with the combined servings.
3. Each recipe is scaled through the shopping repository and merged by the
   aggregation rules of §4.1 → duplicate-free, category-grouped lines.
4. The new list is marked `sourceType: 'meal_plan'` with the distinct recipe ids
   as provenance; default title is `Meal plan: <plan title>`.
5. If any referenced recipe cannot be resolved, the partially created list is
   deleted and the error is returned (HTTP 400 / typed `ShoppingError`), so no
   half-built list is left behind.

The response contains `{ list, items, groups, totals, range, recipes, entries }`
where `range` reports the covered dates/days and `entries` gives the included and
excluded counts.

### 5.3 Walkthrough

```bash
curl -sS -b cookies.txt -X POST http://localhost:3000/api/shopping-lists/from-meal-plan \
  -H 'content-type: application/json' -d '{
    "plan": {
      "title": "Week 1",
      "startDate": "2026-01-05",
      "endDate": "2026-01-11",
      "entries": [
        {"date":"2026-01-05","mealType":"dinner","recipeId":"ghormeh-sabzi","servings":4},
        {"date":"2026-01-07","mealType":"dinner","recipeId":"ghormeh-sabzi","servings":4}
      ]
    },
    "from": "2026-01-05",
    "to": "2026-01-07"
  }'
```

Saving, editing and reusing a plan needs a persistence layer that does not exist
yet — treat the payload as transient input.

---

## 6. Limits quick reference

| Area | Limit |
| --- | --- |
| Password | ≥ 8 chars (registration), ≤ 1024 UTF-8 bytes |
| Email | ≤ 320 chars, must contain a dot in the domain part |
| Display name | required, ≤ 100 chars |
| Session | 30 days default, ≤ 366 days |
| Recovery token | 1 hour, single-use |
| Verification token | 24 hours, single-use |
| Collection name | ≤ 200 chars |
| Private note | ≤ 20 000 chars |
| Personal rating | integer 1–5 |
| Shopping list title | ≤ 160 chars |
| Preference list | ≤ 50 items, each ≤ 80 chars |
| Favourite duration | 1–1440 minutes |
| Notification preference keys | ≤ 30 |
| Meal plan range | ≤ 366 days |
| Uploads (library) | 5 MB, JPEG/PNG/WebP/GIF/AVIF only (see guide 10) |

## 7. What you cannot do yet

- No root layout → no page renders and `npx next build` fails.
- No UI for preferences, consent, cookbook, shopping lists or meal plans.
- No API route for preferences or meal plans.
- No endpoint or page to finish a password reset with a recovery code; recovery
  codes are only written to `local_outbox`.
- No email delivery of any kind.
- No saved meal plans (build the payload, generate the shopping list).
- No photo upload endpoint (only `GET /api/uploads/...` exists; see guide 10).
