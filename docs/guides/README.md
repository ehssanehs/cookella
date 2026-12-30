# Cookella — documentation set (English)

Cookella is an international, bilingual (English `ltr` / Persian `rtl`) cooking-education and
food-discovery platform delivered by the AI Development Orchestrator (PR
[ehssanehs/cookella#1](https://github.com/ehssanehs/cookella/pull/1), branch
`orchestrator/run-3qj038s6`).

Stack: Next.js 16.5.3 App Router + React 19.3.1 + TypeScript 7.1.2, Node.js ≥ 24 (built-in
`node:sqlite`, no ORM, no external database, no API keys, no network at runtime), npm.

> **Status of the delivery (updated after commit `2dc55c0`).** The web layer is now buildable and
> runnable: `src/app/layout.tsx` (root layout with `lang`/`dir`), `src/proxy.ts`, `next.config.mjs`,
> a real `npm run build` (PWA artifacts + `next build`), `npm start` = `next start`, the
> `/[locale]` homepage, `/sitemap.xml` and `/robots.txt` routes, `npx tsc --noEmit` with 0 errors,
> and `npm test` 718/718. A smoke run against `next start` returns 200 for `/en`, `/fa`,
> `/en/countries`, `/fa/categories`, `/en/search`, `/en/recipes/ghormeh-sabzi`, `/robots.txt` and
> `/sitemap.xml`; `/` redirects 307 → `/en`; `/fa` renders `<html lang="fa" dir="rtl">`.
> Remaining product gaps (UI pages for cookbook, shopping, meal plans, profile, submissions,
> moderation, admin; password-recovery code consumption; `POST /api/uploads`; proxy trust for rate
> limiting) are listed in `00-qa-code-review.md` → *Resolution status*.

## Documents

| # | Document | What it is for |
| --- | --- | --- |
| 00 | [00-qa-code-review.md](en/00-qa-code-review.md) | Code-quality review of PR #1: verified evidence, strengths, blockers, fix order |
| 01 | [01-features-and-capabilities.md](en/01-features-and-capabilities.md) | Every capability and feature area, with the source files that implement it |
| 02 | [02-deployment-linux.md](en/02-deployment-linux.md) | Production deployment on Linux (systemd + nginx + TLS + backups) |
| 03 | [03-deployment-cpanel.md](en/03-deployment-cpanel.md) | Deployment on cPanel (Setup Node.js App / Passenger) and its limits |
| 04 | [04-deployment-aapanel.md](en/04-deployment-aapanel.md) | Deployment on aaPanel (Node project, Supervisor, reverse proxy, SSL) |
| 05 | [05-updates-and-maintenance.md](en/05-updates-and-maintenance.md) | How future updates arrive and how to apply, verify, and roll them back |
| 06 | [06-discovery-and-search.md](en/06-discovery-and-search.md) | User guide: countries, regions, categories, homepage modules, search |
| 07 | [07-recipes-and-cooking.md](en/07-recipes-and-cooking.md) | User guide: recipe pages, scaling/units, cooking mode, SEO/offline |
| 08 | [08-account-cookbook-shopping-meal-plans.md](en/08-account-cookbook-shopping-meal-plans.md) | User guide: accounts, preferences, cookbook, shopping lists, meal plans |
| 09 | [09-community-reviews-submissions-moderation.md](en/09-community-reviews-submissions-moderation.md) | User guide: ratings, reviews, social, submissions, moderation |
| 10 | [10-admin-and-operations.md](en/10-admin-and-operations.md) | Operator guide: admin config, permissions, billing, AI quotas, backups |

Persian (فارسی): [`fa/README.md`](fa/README.md).

Each document also has a `.sha256` companion; `SHA256SUMS.txt` lists every file.

## Facts used throughout

- **Data**: SQLite file at `COOKELLA_DB` or `./data/cookella.db`; uploads under `./data/uploads`
  (5 MB per file, MIME allow-list); backups under `./data/backups`; `data/` is gitignored.
- **Commands**: `npm test` (node --test), `npm run db:migrate -- --db <path>`, `npm run seed`,
  `npm run backup`, `npm run restore`, `npm run build` (PWA assets only),
  `npx next build` / `npx next start` (once the layout/types gaps are fixed).
- **Languages**: `/en` and `/fa` locale routing; Persian renders right-to-left.
- **Out of scope**: AI-generated cooking videos (requirements §5 deferred — no video asset is
  created, rendered or stored anywhere).
