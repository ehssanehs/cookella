# Cookella — Admin and Operations Guide

> **Update (commit `2dc55c0` on `orchestrator/run-3qj038s6`):** the delivery blockers described in this guide are fixed — `npm test` 718/718, `npx tsc --noEmit` 0 errors, `npm run build` runs the PWA step and `next build`, and a smoke run returns 200 for `/en`, `/fa`, `/en/countries`, `/fa/categories`, `/en/search`, `/en/recipes/ghormeh-sabzi`, `/robots.txt`, `/sitemap.xml` with `<html lang="fa" dir="rtl">`. Where a section below still calls a P0 gap open, read it as the finding that has since been closed; the full list and the remaining gaps are in `00-qa-code-review.md` → *Resolution status*.


Runbook for the operator: permissions, live configuration, CMS/SEO, coupons and
plans, AI quotas, audit data, uploads, backup/restore and the checklist to follow
today.

All paths are relative to the repository root. Inspected tree: branch
`orchestrator/run-3qj038s6` of `ehssanehs/cookella` (PR #1). Requirement
references (`PRD §x`) point to `docs/COOKELLA-PRODUCT-REQUIREMENTS.md`.

---

## 0. Current status (read this first)

- **Tests:** 715 tests, 714 pass, 1 fail (`public/icons/icon-192.png` missing in
  the published PR).
- **`npx next build` fails:** there is no `src/app/layout.tsx` root layout.
  **`npx tsc --noEmit` reports 270 errors.** Do not plan a production cut-over
  until these are fixed.
- **`npm run build` does not build the app** — it regenerates PWA assets only
  (`scripts/build-pwa.mjs`). `npm start` runs `src/index.ts`, which is still the
  scaffold `greet()` module. There is no `next.config`.
- **No admin or moderation UI pages exist.** Every admin capability below is a
  repository/domain call or a direct SQLite write, except the moderation
  endpoints listed in guide 09.
- **No `/[locale]` homepage page**, no `src/app/sitemap.ts`, no
  `src/app/robots.ts` (only pure XML/txt builders and an assembly module).
- **No HTTP API for** config, homepage modules, SEO, workflow administration,
  plans, coupons, AI quota jobs or audit.
- **AI is deterministic and offline** (`local-deterministic`); no external model
  provider is configured. **AI-generated videos are out of scope.**
- **194 `.npm/_cacache` files** are committed in the PR.

---

## 1. Roles and permissions

Code: `src/server/domain/admin/permissions.ts`. Pure matrix, no caching.

| Role | config | homepage | seo | workflow | audit |
| --- | --- | --- | --- | --- | --- |
| `super_admin` | read/write | read/write | read/write | read/write | read |
| `content_admin` | read/write | read/write | read/write | read/write | read |
| `editor` | — | read/write | read/write | read/write | — |
| `moderator` | — | read | — | read/write | — |
| `translator` | — | read | read/write | read | — |
| `support`, `creator_manager` | — | read | read | — | — |
| `user`, `creator`, unknown roles | — | — | — | — | — |

- Permissions: `config.read`, `config.write`, `homepage.read`, `homepage.write`,
  `seo.read`, `seo.write`, `workflow.read`, `workflow.write`, `audit.read`.
- Every admin repository calls `assertAdminPermission(actor, permission)` before
  touching the database; the actor is `{ id, role }` and the id lands in
  `audit_log.actor_id`.
- Unknown role strings have **no** permissions. Changing a role is a direct
  `UPDATE users SET role = ? WHERE id = ?`.

Seeded accounts (see §10): `admin@cookella.example` (super_admin),
`editor@…`, `moderator@…`, `translator@…` (fa), `demo@…` (user),
`chef@…` (creator).

---

## 2. Runtime configuration

Code: `src/server/repositories/admin-config.repository.ts` over the `config`
table (migration 0006). **No cache:** a `set()` is visible to the very next
`get()` in the same process and to other connections without a restart.

- Row: `key`, `value`, `value_type` (`string` | `number` | `boolean` | `json`),
  `category`, `description`, `is_public`, `updated_by`, timestamps.
- Key pattern `^[a-z][a-z0-9_.-]{0,99}$`; string values ≤ 100 000 characters.
- `set(actor, { key, value, valueType?, category?, description?, isPublic? })`
  requires `config.write`, validates, runs in one savepoint and writes an
  `audit_log` row with before/after state. **Non-public values are redacted in
  the audit snapshot** (`redacted: true`).
- `list({ category? })` and `get(key)` for reads (plus `setJson(actor, key, value)`
  as a convenience for JSON values).

Seeded keys:

| Group | Keys |
| --- | --- |
| Access restrictions | `maintenance_mode`, `registration_enabled`, `submissions_enabled`, `guest_browsing_enabled`, `access_blocked_countries` (JSON array of ISO codes) |
| AI | `ai_enabled`, `ai_free_daily_limit`, `ai_premium_daily_limit`, `ai_default_max_attempts`, `ai_assistant_enabled`, `ai_recipe_generation_enabled`, `ai_substitution_enabled`, `ai_meal_planning_enabled`, `ai_image_recognition_enabled` |
| Site / i18n / billing | `site_name`, `default_locale`, `hreflang_enabled`, `recipe_validation_enabled`, `base_currency`, `default_currency`, `supported_currencies`, `exchange_rates` |

Typed readers: `readAccessRestrictions()` returns `{ maintenanceMode,
registrationEnabled, submissionsEnabled, guestBrowsingEnabled, blockedCountries }`
with defaults `false, true, true, true, []`; `readAiSettings()` returns
`{ enabled, freeDailyLimit, premiumDailyLimit, defaultMaxAttempts, features }`
(features keyed by `assistant`, `recipe_generation`, `substitution`,
`meal_planning`, `image_recognition`).

Example — flip a switch without a deploy:

```ts
// save as scripts/set-config.ts and run: node scripts/node-run.mjs scripts/set-config.ts
import { DatabaseSync } from 'node:sqlite';
import { AdminConfigRepository } from '../src/server/repositories/admin-config.repository.ts';

const db = new DatabaseSync(process.env.COOKELLA_DB ?? 'data/cookella.db');
const config = new AdminConfigRepository(db);
config.set({ id: 1, role: 'super_admin' }, { key: 'maintenance_mode', value: true });
console.log(config.readAccessRestrictions());
```

> Enforcement gap: these flags are read by the typed readers, but no page or
> route consults `readAccessRestrictions()` today. Setting `maintenance_mode`
> changes the data, not the behaviour, until the public surfaces read it.

---

## 3. CMS: homepage modules, SEO and versioning

### 3.1 Homepage modules

`src/server/repositories/homepage.repository.ts` (+
`src/server/domain/homepage/assembly.ts` and
`src/server/domain/discovery/ranking.ts`).

- Table `homepage_modules` (migration 0008) + owned `homepage_module_items`.
- Kinds: `hero`, `featured_cuisines`, `trending`, `new`, `seasonal`,
  `collections`, `search_prompt`, `custom`.
- Fields: `key`, `kind`, bilingual `title_en/fa` and `subtitle_en/fa`,
  `position`, `is_active`, `config` JSON (for example `{ "limit": 4 }`), and a
  scheduling window `starts_at` / `ends_at`.
- Write methods (all need `homepage.write`, all audit-logged): `create`,
  `update`, `reorder(orderedKeys)`, `setFeaturedItems(moduleKey, items)`.
- Featured overrides: ordered references of type `recipe`, `country`, `category`
  or `collection`. Emptying the list restores the computed default selection.
  Overrides pointing at unpublished/deleted recipes or inactive taxonomy are
  filtered out at assembly time.
- `list({ includeInactive })`, `get(key)`, `listActive(atIso)`,
  `listFeaturedItems(moduleKey?)` for reads.
- `assembleHomepage(db, { locale, now })` returns only active, in-window modules
  in `position` order, localised (`en` ltr / `fa` rtl), enforcing per-kind limits
  (`hero: 4`, `trending: 6`, `new: 6`, `seasonal: 6`, `collections: 6`) and a
  fixed map of `ORDER BY` clauses — user input never reaches `ORDER BY`.

**Gap:** nothing renders the assembled homepage. There is no `/[locale]` page.

### 3.2 SEO metadata

`src/server/repositories/seo.repository.ts` over `seo_metadata` (migration 0008).

- Page types: `homepage`, `recipe`, `country`, `region`, `category`,
  `collection`, `static`, `tag`; locales `en` and `fa`; one default row per
  `(entity_type, entity_id = 0, locale)`.
- Columns: `title` (template), `description`, `canonical_path` (locale-relative
  template like `/recipes/{slug}`), `keywords`, `og_title`, `og_description`,
  `og_image`, `noindex`.
- Methods: `listPageMetadata`, `getPageMetadata`, `updatePageMetadata` (requires
  `seo.write`, audit-logged), `resolveMetadata({ pageType, locale, variables,
  siteName, baseUrl })`.
- `resolveMetadata` renders `{placeholder}` tokens and returns title,
  description, canonical path + absolute URL, social image, Open Graph fields,
  robots directive and `hreflang` alternates for `en`, `fa` and `x-default`.
  Changing one locale's canonical template immediately changes the other locale's
  hreflang output.
- Validation: canonical paths must be root-relative; social images must be
  root-relative or `http(s)` URLs (`javascript:` and `data:` are rejected).
- Missing page-type defaults are inserted on construction with `INSERT OR IGNORE`,
  so seeded rows are never overwritten.

### 3.3 Versioning, corrections and safety copy

- `versions` (migration 0008): per-recipe snapshots with `version_number`,
  `snapshot` JSON, `change_summary`, `created_by`, unique per
  `(recipe_id, version_number)`. **No writer exists**; the recipe-detail
  repository only reads `MAX(created_at)` to show a "last reviewed" date.
- `corrections`: per-recipe `field`, `description`, `proposed_value`, status
  `open` | `accepted` | `rejected` | `duplicate`, `handled_by`,
  `resolution_note`. **No repository code reads or writes it yet.**
- `food_safety_content`: bilingual safety copy seeded by `npm run seed`, no code
  path beyond the seed.

So: versioning is **provisioned in the schema only**. Do not promise editors a
revision history UI.

---

## 4. Publication workflow administration

`src/server/repositories/workflow.repository.ts`, canonical definitions in
`src/server/domain/workflow/publication-workflow.ts`.

- `publication_workflow_states` is materialised from the canonical eight states
  on first use (one row per state: `label_en/fa`, `description_en/fa`,
  `position`, `is_terminal`, `allowed_next` JSON, `is_enabled`).
- Admins with `workflow.write` can relabel, describe, reorder, enable/disable and
  rewire `allowed_next`. They **cannot add or delete states** — the set is fixed
  to the `submissions.status` / `recipes.status` CHECK constraints.
- `applyTransition(actor, submissionId, targetState, { note })` enforces the
  stored graph and enabled flags, updates submission + linked recipe, and writes
  an audit row in the same savepoint. It is the single path used by all
  moderator actions (guide 09).
- Disabling a state makes any transition into it fail with
  `STATE_DISABLED` → HTTP 409 `ILLEGAL_TRANSITION`. Editing a live workflow
  mid-review is the fastest way to strand submissions; change it deliberately.

---

## 5. Plans, entitlements and coupons

Code: `src/server/repositories/billing.repository.ts`,
`src/server/domain/billing/{entitlements,currency,errors,payment-provider}.ts`,
`src/server/domain/coupons/service.ts`.

### 5.1 Plans and pricing (seeded)

- Tables: `plans`, `plan_prices`, `entitlements`, `subscriptions`, `invoices`,
  `coupons`, `coupon_usage` (migration 0005).
- Seeded plans: `free` (tier free, no trial), `premium_monthly` and
  `premium_annual` (tier premium, 14-day trial).
- Seeded prices (minor units): premium monthly 999 USD / 899 EUR / 799 GBP /
  590 000 000 IRR (IR only); premium annual 9 990 USD / 8 990 EUR / 7 990 GBP /
  5 900 000 000 IRR.
- Billing config (`base_currency`, `default_currency`, `supported_currencies`,
  `exchange_rates`) is read live from `config`.
- Repository methods: `listPlans`, `getPlanByCode`, `listPlanPrices`,
  `getPlanEntitlements`, `getUserEntitlements`, `getPlanPricing`,
  `purchasePlan`, `cancelSubscription`, `syncExpirations`, `billingHistory`,
  `listInvoices`, `listSubscriptionEvents`.

**Gap:** there is no admin CRUD for plans, prices or entitlements. Editing them
means direct SQL or extending the seed script. There is also no checkout page or
route, and the payment provider is the offline `LocalPaymentProvider`
(deterministic ids, approves unless a test injects a decline).

### 5.2 Entitlements

`EntitlementService` resolves every decision from SQLite: current subscription →
plan → `entitlements` rows → optional per-user overrides. No method accepts a
tier, plan or limit from the caller, so client state cannot claim premium.
Lapsed subscriptions are synchronised before each resolution, so an expired
subscription downgrades on the next check.

### 5.3 Coupons

`CouponService` (construct with `new CouponService(db)`):

- Shape: percent (1–100) or fixed amount in minor units; optional single-plan
  scope, optional currency, minimum order amount, `starts_at` / `expires_at`,
  global `max_redemptions`, `per_user_limit`, `is_active`.
- `validate` / `validateCoupon({ code, planId, currency, amountCents, userId? })`
  returns a discriminated result with a precise rejection reason:
  `coupon_not_found`, `coupon_inactive`, `coupon_not_yet_valid`,
  `coupon_expired`, `coupon_plan_mismatch`, `coupon_currency_mismatch`,
  `coupon_min_amount_not_met`, `coupon_exhausted`, `coupon_user_limit_reached`,
  `coupon_invalid`, `invoice_not_found`, `invoice_already_discounted`.
- `apply` / `applyCoupon({ invoiceId, code, userId? })` validates, then in one
  savepoint writes the discounted `amount_cents` and `discount_cents` on the
  invoice, records a `coupon_usage` row and increments `redemption_count`.
- Discount arithmetic is integer minor units with `BigInt` intermediates
  (half-up rounding) — no floating-point drift.
- Seeded codes: `WELCOME20` (20 %, 1 000 redemptions, 1 per user),
  `ANNUAL30` (30 %, annual plan only, 500 redemptions), `SAVE5`
  (fixed 500 = 5 USD off monthly), `EXPIRED25` (deliberately expired).

**Gap:** coupons are seeded only; there is no admin CRUD route and no coupon page.

---

## 6. AI jobs, quotas and cost

Code: `src/server/domain/ai/{jobs,quotas}.ts`. Feature names: `assistant`,
`recipe_generation`, `substitution`, `meal_plan`, `image_recognition`
(aliases such as `ai_assistant` / `meal_planning` are normalised).

- **Jobs:** one row in `ai_jobs` per invocation — feature (`type`), status
  (`queued` | `running` | `success` stored as `succeeded` | `failed`),
  deterministic SHA-256 `input_hash`, `output_ref`, `duration_ms`, cost micros,
  and per-attempt rows in `ai_job_attempts`. Retries are bounded by
  `maxAttempts` (default 3, from `ai_default_max_attempts`, hard-capped). All
  attempts failing → `ok: false` with `output: null`; partial provider output is
  discarded, never stored. `listJobs(filter)`, `getJob`, `listAttempts`,
  `listRecognitionCorrections`.
- **Quotas:** per-feature, per-period counters (`day`, `week`, `month`, `total`)
  keyed by the UTC period boundary. `check` / `assertAvailable` / `consume` /
  `listAvailability` / `getUsage`; premium-only features return
  `AI_PREMIUM_FEATURE_REQUIRED`; exhaustion returns `AI_QUOTA_EXHAUSTED` with
  limit, usage, reset time and a localised upgrade prompt.
- **Availability switches** read `config` on every call: master `ai_enabled`,
  per-feature `ai_*_enabled`, plus tier-level switches.
- **Cost:** estimated cost is appended to a ledger in integer micros and
  aggregated per user / feature / period by `aggregateCost`.

**Status:** administration is via `config` keys (§2) and the service methods.
There is no HTTP route, no UI and **no real provider** — no AI job is created
until some code path calls the service.

---

## 7. Notifications

`src/server/repositories/notification.repository.ts`; API in guide 09
(`GET /api/moderation/notifications`, `POST /api/moderation/notifications/:id/read`).

- Types: `account_verification`, `password_recovery`, `subscription`,
  `submission_status`, `moderation_outcome`, `comment`, `follow`, `system`,
  `digest`; channels `in_app` and `email`.
- Only `in_app` rows are produced; there is no mail transport. Password and
  verification messages go to `local_outbox` instead.

---

## 8. Audit and analytics data

- `audit_log` (migration 0007 + `audit.repository.ts`): `actor_id`, `action`,
  `entity_type`, `entity_id`, `before_state`, `after_state`, `ip_address`,
  `user_agent`, `created_at`. Every admin repository appends inside the same
  savepoint as the change, so a failed write never leaves an orphan entry.
  Actions seen in code include `workflow.transition`, `moderation.<action>`,
  `report.<action>`, plus config/homepage/SEO update entries.
- There is **no audit reader UI or route**. For an operator summary, query the
  table directly.
- `analytics_events` (migration 0007) is **provisioned but unused** — no writer
  and no reader in `src/`. Any retention or reporting promise about analytics is
  currently vacuous; the PRD data-retention items are not implemented.
- `notifications` and `outbox` from the same migration are the only other
  event-ish tables.

---

## 9. Uploads: handling, serving and retention

Code: `src/server/domain/security/uploads.ts`,
`src/server/repositories/upload.repository.ts`, route
`src/app/api/uploads/[...key]/route.ts`.

**Accepted:** `image/jpeg`, `image/png`, `image/webp`, `image/gif`,
`image/avif`. **Refused:** SVG, HTML, PDF, archives, scripts,
`application/octet-stream`.

Defence in depth on every upload:

1. MIME allow-list, extension allow-list, and extension ↔ MIME agreement.
2. Magic-byte sniffing must match both.
3. **Size limit 5 MB** per file on the real byte length (8 MB for
   `ai_recognition_input`).
4. Filenames sanitised for display only; the stored name is a fresh UUID.
5. Containment: every path resolves inside the upload root, checked with
   `path.relative`; symlinks refused, directories never served.
6. Serving content type is derived from the validated storage-key extension, with
   `X-Content-Type-Options: nosniff`, a restrictive CSP and
   `Content-Disposition: inline`.

- URLs: `GET|HEAD /api/uploads/<kind>/<yyyy>/<mm>/<uuid>.<ext>`; the adapter
  exports **only GET and HEAD**, so `POST` to that path is not a route.
- Kinds: `general`, `review_photo`, `cooking_result_photo`,
  `ai_recognition_input`, `recipe_image`, `submission_image`, `profile_avatar`.
- Attachment metadata lives in `upload_attachments`: `id`, `kind`,
  `target_type`, `target_id`, `owner_id`, `storage_key`, `url`,
  `original_filename`, `mime_type`, `extension`, `size_bytes`, `sha256`,
  `caption`, `created_at`.
- If the metadata insert fails after a file is stored, the file is removed
  best-effort so no orphan remains.
- **Retention: there is no retention policy, no scheduled cleanup and no delete
  API.** Files live under `data/uploads` (`COOKELLA_DB` does not move them;
  the root is derived from the workspace). Deleting an attachment row does not
  delete the file. Plan disk growth and manual pruning yourself.
- **Gap:** no upload POST endpoint exists, so files can only be created by
  calling `storeUpload` / `attach*Photo` from code.

---

## 10. Backup, restore, seed and migrate

| Command | What it does |
| --- | --- |
| `npm run db:migrate` | Applies pending SQL from `src/db/migrations/` (`0001`…`0008`). Flags: `--db <path>`; honours `COOKELLA_DB`. |
| `npm run seed` | Applies migrations, then idempotently upserts the bilingual catalogue (taxonomy, 26 recipes, demo accounts, plans, prices, coupons, config, homepage modules, SEO, food-safety copy). Flags: `--db <path>`, `--dry-run`. |
| `npm run backup` | `VACUUM INTO` a timestamped, integrity-checked snapshot into `data/backups/` (`cookella-<timestamp>.db`). Flags: `--db`, `--dir`. |
| `npm run restore -- data/backups/<file>.db` | Verifies the backup with `PRAGMA integrity_check` twice, stages beside the target, swaps atomically, removes stale `-wal`/`-shm`/`-journal`. `--db <path>` optional. |

Notes:

- Database location: `COOKELLA_DB` if set, else `./data/cookella.db`. The file and
  `data/` are created on first use, in WAL mode with foreign keys on. `data/` is
  git-ignored — never commit the database or uploads.
- Stop the app before restoring: open connections keep pointing at the replaced
  file. Both scripts print a JSON report and exit non-zero on failure.
- Seeded credentials: `admin@cookella.example` / `CookellaAdmin!2026`
  (super_admin) and `CookellaDemo!2026` for `editor@`, `moderator@`,
  `translator@`, `demo@`, `chef@`. **Change or delete these before any public
  exposure**, and remember `npm run seed` recreates them.
- `scripts/node-run.mjs` is the launcher that adds `--experimental-sqlite` on
  Node versions that need it; use it for any custom script.

---

## 11. Known gaps that affect operations

| Area | Reality |
| --- | --- |
| Build/serve | No root layout; `next build` fails; `npm start` is a scaffold |
| Admin UI | None — no pages for config, homepage, SEO, workflow, coupons, audit |
| Moderation UI | None — API only (`/api/moderation/**`) |
| Public homepage | Modules assemble in code, but no `/[locale]` page |
| Sitemap / robots | Pure builders only; no `src/app/sitemap.ts` or `robots.ts` |
| Access flags | `maintenance_mode`, `registration_enabled`, etc. are not enforced by any surface |
| Versioning / corrections | Tables only, no writer |
| Analytics | `analytics_events` unused, no retention |
| Uploads | Read path only; no POST, no retention policy |
| Plans / coupons | Seeded only; no admin CRUD; no checkout surface |
| Notifications | In-app only; no email transport |
| Rate limiting | In-memory per process, wired only on auth routes |
| Repo hygiene | 194 `.npm/_cacache` files committed |

---

## 12. Operator checklist for today

1. **Do not cut over.** Confirm `npx next build` still fails and hold any public
   deployment until a root layout and the type errors are fixed.
2. **Pin the database path.** Export `COOKELLA_DB` (absolute path) in the
   service environment so API routes, pages and scripts all use the same file.
3. **Prepare the database.**
   `npm run db:migrate` then `npm run seed`, and check the JSON report.
   Re-running the seed is safe (idempotent by natural key).
4. **Take a baseline backup.** `npm run backup`, and confirm the JSON report says
   the snapshot passed its integrity check. Schedule this (cron) before any data
   change; restoring requires stopping the app.
5. **Rotate the seeded credentials** — change the admin/editor/moderator/demo
   passwords or delete those rows (remember the seed recreates them on next run).
6. **Write the real configuration** through `AdminConfigRepository.set`:
   `site_name`, `default_locale`, `base_currency`, `supported_currencies`,
   `exchange_rates`; then `readAccessRestrictions()` and `readAiSettings()` to
   verify the effective values. Remember the flags are not enforced yet.
7. **Set the AI switches** deliberately: `ai_enabled` and the per-feature keys,
   plus `ai_free_daily_limit` / `ai_premium_daily_limit` /
   `ai_default_max_attempts`. With no provider wired, leaving them at defaults is
   harmless.
8. **Check billing data before selling anything:** `plans`, `plan_prices`,
   `entitlements` rows and the seeded coupons (`WELCOME20`, `ANNUAL30`, `SAVE5`).
   Disable `EXPIRED25`-style expired promos or keep them as demo data.
9. **Create the uploads directory** (`data/uploads`) with write permission for the
   app user and size it in your monitoring; note there is no cleanup job.
10. **Verify the account flows end to end**: register → login → logout through
    `/api/auth/*`, and confirm the `cookella_session` cookie has `HttpOnly`,
    `SameSite=Lax`, `Secure`. Remember recovery codes only land in
    `local_outbox`, and there is no reset page.
11. **Test the moderation path with a seeded moderator**: `GET
    /api/moderation/submissions`, then one action (for example `request-changes`)
    and confirm the audit row and the in-app notification appeared.
12. **Establish review cadence for the gaps** — no admin UI, no homepage,
    no sitemap/robots, no contributor submission route, no upload POST. Until
    those exist, any content edit is a repository call or direct SQL, and must
    be done with the app stopped or against the live file with `PRAGMA
    busy_timeout` in mind.
