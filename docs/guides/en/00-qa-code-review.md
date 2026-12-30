# Cookella — QA code review of PR #1

> **Update (commit `2dc55c0` on `orchestrator/run-3qj038s6`):** the delivery blockers described in this guide are fixed — `npm test` 718/718, `npx tsc --noEmit` 0 errors, `npm run build` runs the PWA step and `next build`, and a smoke run returns 200 for `/en`, `/fa`, `/en/countries`, `/fa/categories`, `/en/search`, `/en/recipes/ghormeh-sabzi`, `/robots.txt`, `/sitemap.xml` with `<html lang="fa" dir="rtl">`. Where a section below still calls a P0 gap open, read it as the finding that has since been closed; the full list and the remaining gaps are in `00-qa-code-review.md` → *Resolution status*.


- **Subject**: `ehssanehs/cookella` pull request #1, branch `orchestrator/run-3qj038s6`
  (commit `c17b04e`), delivered by the AI Development Orchestrator.
- **Method**: fresh clone, `npm ci`, `npm test`, `npm run build`, `npx next build`,
  `npx tsc --noEmit`, plus source inspection of `src/`, `scripts/`, `test/`, `public/`.
  Nothing was modified in the branch.
- **Verdict**: **not merge-ready as delivered.** The domain/data layer is strong; the web layer
  cannot build or start, and the publication has hygiene defects.

## 1. Executed evidence

| Check | Result |
| --- | --- |
| `npm ci` | 29 packages installed, no errors |
| `npm test` | **715 tests, 714 pass, 1 fail** — `test/pwa.test.mjs:674`, `ENOENT public/icons/icon-192.png` |
| `npm run build` | passes, but it is **not a Next build**: `scripts/build-pwa.mjs` prints “PWA build complete: cookella-v270736fb9343, 14 precached paths, 3 manifests” |
| `npx next build` | **fails**: every page route reports “doesn't have a root layout” (`13` page routes, no `src/app/layout.tsx`) |
| `npx tsc --noEmit` | **270 errors**: 142 × TS2591 (no Node types wiring), 71 × TS2339 (union narrowing in pages), 20 × TS7006 (implicit any), 16 × TS2322, 7 × TS2307 (`next/navigation`, `next/headers` unresolved), 5 × TS2345, 3 × TS2552, 2 × TS2503 |
| Repository content | 421 files in the PR, of which **194 are `.npm/_cacache` blobs** (npm cache committed at repo root) |

Correction to an earlier reading: `"use client"` **is** present (single-quoted) in
`src/components/auth/AuthForm.tsx`, `src/components/cooking/CookingMode.tsx` and
`src/components/recipes/IngredientList.tsx`. The three hook-using components are correctly marked;
the other seven components are hook-free. This is not a defect.

## 2. Strengths

- **Testing**: 65 test files, 36,491 test lines against 53,976 source lines; the suite runs offline
  in ~45 s with `node --test` and exercises SQL repositories, domain rules, migrations, seeding,
  backup/restore, and PWA output.
- **Architecture**: framework-agnostic domain under `src/server/domain/*` (22 areas), repositories
  with parameterized SQL, thin Next.js `route.ts`/`page.tsx` adapters; no ORM and no external
  services.
- **Security**: `scrypt` password hashing with parameter validation (`domain/auth/passwords.ts`);
  session cookie defaults `HttpOnly` + `Secure` + `SameSite=Lax` (30-day `cookella_session`);
  token-bucket rate limiter on auth routes; upload validation by magic bytes, MIME allow-list,
  size cap (5 MiB; 8 MiB for recognition inputs) and filename sanitisation; spam guard and report
  queue; no `dangerouslySetInnerHTML`.
- **Data**: 8 SQL migrations (identity/taxonomy, recipes, ratings/reviews/reports,
  cookbook/shopping/history, billing/entitlements, AI quotas/config, notifications/audit/analytics,
  CMS/SEO/versioning), migrator, idempotent bilingual seed, deterministic backup/restore scripts.
- **Product surface**: bilingual en/fa dictionaries and RTL handling, SEO builders (metadata,
  JSON-LD, sitemap/robots as domain functions), versioned service worker with precache, units
  conversion with per-ingredient density.

## 3. Blockers (fix before merge)

1. **No root layout** → `npx next build` fails for all 13 page routes. Needs
   `src/app/layout.tsx` (html `lang`/`dir` per locale) and a `next.config`.
2. **`npx tsc --noEmit` = 270 errors**: `tsconfig.json` lacks `"types": ["node"]` (142 × TS2591)
   and `module: "NodeNext"` cannot resolve `next/navigation` / `next/headers` (7 × TS2307), which
   cascades into 71 × TS2339 in pages when control-flow narrowing on union results breaks.
3. **`npm run build` is not an application build**: it only emits PWA artefacts. A real
   `next build` (and its output) must be the gate evidence, otherwise “build green” means nothing.
4. **`npm start` starts nothing**: `src/index.ts` is still the scaffold stub (`greet()` →
   “Hello, cookella!”). The entry point must launch the Next server.
5. **1 failing test in the published branch**: `public/icons/icon-192.png` (and its three PNG
   siblings) exist in the orchestrator workspace but were not published, because the publisher
   ships text files only.
6. **194 `.npm/_cacache` files committed** (46 % of the PR): add `.npm` to the publish skip list and
   publish binary assets (icons) properly.

## 4. Important findings (fix soon)

- **UI is not exercised by tests**: no test renders React (`react-dom/server` unused); 83
  `readFileSync` calls mean page “tests” mostly scan source text. Nothing would have caught the
  missing layout or the type breakage.
- **Missing routes vs requirements**: no `/[locale]` homepage page, no Next `sitemap.ts`/`robots.ts`
  routes (only domain builders), and no UI pages for cookbook, shopping lists, meal plans,
  profile/preferences, submissions, moderation, admin or creator profiles — those exist only as
  domain services and API routes. `/api` exposes auth, cookbook, shopping, moderation, uploads;
  preferences and meal plans have **no API route at all**.
- **Password recovery is not consumable**: `completePasswordReset` exists but no route calls it;
  codes only land in `local_outbox` (no SMTP anywhere).
- **No `POST /api/uploads`**: only `GET|HEAD /api/uploads/[...key]` exists.
- **Service worker precaches `/en` and `/fa`**, which have no page today → `cache.addAll` would
  fail install.
- **SEO placeholder**: `generateMetadata` falls back to `https://cookella.example`, so canonical
  and hreflang URLs would point at a placeholder domain.
- **Rate limiting**: in-memory per process, wired only to auth routes; keyed on the left-most
  `X-Forwarded-For` with no trusted-proxy configuration (spoofable unless the reverse proxy
  overwrites the header).
- **`Secure` session cookie has no opt-out**: a plain-HTTP deployment silently breaks login.
- **Seed reactivates demo accounts**: `npm run seed` upserts six `@cookella.example` accounts with
  `status: 'active'` and a seeded password hash — re-running it in production re-activates the
  suspended demo admin.
- **No retention logic** for uploads or backups; `analytics_events` has no reader/writer.
- **README overstates reality**: presents `npm run build` as the build, claims per-page test
  coverage, and documents a `getValue()` config method that does not exist.

## 5. Minor

- `next-env.d.ts` and `AGENTS.md` are listed in `.gitignore` yet committed.
- `src/lib/db/migrations/.gitkeep` is an unused leftover next to `src/db/migrations`.
- `package.json` has no `engines` field although README requires Node ≥ 24.
- `allowImportingTsExtensions` with `module: NodeNext` and `.tsx` import specifiers in App Router
  pages is a fragile combination for Next.
- Page count is 13, not 17 (API route handlers are not pages).

## 6. Recommended fix order

1. `src/app/layout.tsx` + `next.config`; make `next build` succeed.
2. Fix `tsconfig.json` (`types: ["node"]`, module resolution for `next/*`) and clear the 270
   type errors.
3. Make `build` a real Next build and `start` a real server; delete the scaffold stub.
4. Publish binary assets (icons) and exclude `.npm` from publishing.
5. Add a build/smoke check to the quality-gate evidence and at least one render test.
6. Add the missing page routes (`/[locale]`, sitemap/robots) and UI pages for cookbook, shopping,
   meal plans, profile, submissions, moderation and admin; wire password-recovery consumption and
   `POST /api/uploads`.

## Resolution status (commit `2dc55c0`, same branch)

Re-verified after the fixes landed on this branch:

| Finding in §3 | Status | Evidence |
| --- | --- | --- |
| 1. Missing root layout → `next build` fails | **fixed** | `src/app/layout.tsx` + `src/proxy.ts`; `npm run build` succeeds (22 routes); `/fa` renders `<html lang="fa" dir="rtl">` |
| 2. 270 `tsc` errors | **fixed** | `npx tsc --noEmit` → 0 errors (`"types": ["node"]`, `moduleResolution: "bundler"`); the fix also caught a real bug — the auth pages read `direction` instead of `dir` from `getHtmlAttributes` |
| 3. `npm run build` is not a Next build | **fixed** | script runs the PWA step and `next build`; `start` is `next start` |
| 4. `npm start` ran the scaffold stub | **fixed** | `src/index.ts` removed; smoke run: `/` 307 → `/en`, `/en` `/fa` `/en/countries` `/fa/categories` `/en/search` `/en/recipes/ghormeh-sabzi` 200 |
| 5. Missing PWA icons (1 failing test) | **fixed** | PNGs regenerated and committed; `npm test` → 718/718 |
| 6. 194 `.npm/_cacache` files committed | **fixed** | untracked; `.npm/`, `.turbo/`, `*.tsbuildinfo` ignored |
| Missing `/[locale]` homepage, `sitemap.xml`, `robots.txt` | **fixed** | new routes; `/sitemap.xml` and `/robots.txt` return 200 with the request origin (or `COOKELLA_SITE_URL`) as base |

Still open (product scope, no longer build blockers): UI pages for cookbook, shopping lists, meal
plans, profile/preferences, submissions, moderation, admin and creator profiles; consuming a
password-recovery code; `POST /api/uploads`; in-memory rate limiting wired only to auth routes and
keyed on `X-Forwarded-For`; `npm run seed` reactivating the demo accounts; no retention for uploads
or backups; `analytics_events` without a reader/writer.
