# Cookella — Community, Reviews, Submissions and Moderation

> **Update (commit `2dc55c0` on `orchestrator/run-3qj038s6`):** the delivery blockers described in this guide are fixed — `npm test` 718/718, `npx tsc --noEmit` 0 errors, `npm run build` runs the PWA step and `next build`, and a smoke run returns 200 for `/en`, `/fa`, `/en/countries`, `/fa/categories`, `/en/search`, `/en/recipes/ghormeh-sabzi`, `/robots.txt`, `/sitemap.xml` with `<html lang="fa" dir="rtl">`. Where a section below still calls a P0 gap open, read it as the finding that has since been closed; the full list and the remaining gaps are in `00-qa-code-review.md` → *Resolution status*.


Guide for contributors and moderators: ratings and reviews, social features,
user-submitted recipes, the editorial workflow, AI-assisted preparation, the
report queue and in-app notifications.

All paths are relative to the repository root. Inspected tree: branch
`orchestrator/run-3qj038s6` of `ehssanehs/cookella` (PR #1). Requirement
references (`PRD §x`) point to `docs/COOKELLA-PRODUCT-REQUIREMENTS.md`.

---

## 0. Current status (read this first)

- **Tests:** 715 tests, 714 pass, 1 fail (`public/icons/icon-192.png` missing in
  the published PR).
- **`npx next build` fails:** no `src/app/layout.tsx` root layout.
  **`npx tsc --noEmit` reports 270 errors.**
- **What has an HTTP API:** moderation/editorial actions, the report queue,
  notifications (`/api/moderation/**`), plus auth, cookbook and shopping (see
  guides 08 and 10).
- **What does not:** ratings, written reviews, cooking-success reports, likes,
  comments, creator profiles, contributor submissions and uploads have
  **repository + domain code only — no route, no page**.
- **No UI page exists** for any of the community or moderation surfaces.
- **AI is deterministic and offline** (`AI_ASSIST_PROVIDER = 'local-deterministic'`);
  there is no external model provider. **AI-generated videos are out of scope.**
- **194 `.npm/_cacache` files** are committed in the PR.

---

## 1. Three different feedback signals — don't mix them up

| Signal | Where it lives | Shape | Visible as |
| --- | --- | --- | --- |
| **Star rating** | `recipes.food_rating_avg/count`, `tutorial_rating_avg/count`; per-user rows in `creator_recipe_ratings` | two independent 1–5 dimensions: *food* and *tutorial* | aggregated averages |
| **Written review** | `recipe_reviews` (`ReviewRepository`) | optional 1–5 `rating`, optional `title`, required `body`, `language`, optional photo attachment | one review per (recipe, user) |
| **Cooking-success report** | `cooking_success_reports` (`ReviewRepository`) | `success` \| `partial` \| `failed`, optional notes | counts per outcome |

Rules that keep them separate:

- A recipe carries **two rating dimensions** (food quality and tutorial quality),
  each 1–5. They are stored per `(recipe, user)` and averaged exactly.
- A cooking-success report **never** changes `reviewCount`, `ratingCount` or
  `averageRating`. `countCookingSuccessReports` and `getRecipeFeedbackSummary`
  report outcome counts on their own.
- One user has at most **one written review per recipe** (unique constraint);
  writing again edits the same row in place (same `id`, same `created_at`,
  new `updated_at`). On update, an omitted `title`/`rating`/`photoAttachmentId`
  keeps its stored value, and an explicit `null` clears it.

### Review fields and limits

| Field | Rule |
| --- | --- |
| `rating` | optional integer 1–5 (`INVALID_RATING` otherwise) |
| `title` | optional, **≤ 120 characters** (`TITLE_TOO_LONG`) |
| `body` | required, trimmed, **≤ 4 000 characters** (`BODY_TOO_LONG`) |
| `language` | `en` or `fa` (`INVALID_LANGUAGE`) |
| `status` | `pending` \| `published` \| `hidden` \| `removed` (default `published`) |
| `photoAttachmentId` | optional reference, never required — the review works without a photo |
| success report `notes` | **≤ 1 000 characters** (`NOTE_TOO_LONG`) |
| report `details` | **≤ 2 000 characters** (`DETAILS_TOO_LONG`) |

**Status: repository only.** No route, no page; `ReviewRepository` is exercised
by `test/review.repository.test.mjs`.

### Photo pipeline

Review photos, cooking-result photos and AI-recognition inputs are stored by the
upload-safety module (`attachReviewPhoto`, `attachCookingResultPhoto`,
`attachRecognitionInputPhoto`). Rules: only **JPEG, PNG, WebP, GIF, AVIF**;
**5 MB** per upload (8 MB for AI recognition input); extension, declared MIME
type and magic bytes must agree; SVG is refused by design. Stored names are
generated UUIDs; serving happens only via `GET /api/uploads/<kind>/<yyyy>/<mm>/<uuid>.<ext>`
with `nosniff` and a restrictive CSP.

**Gap:** there is no `POST` upload endpoint, so a user cannot actually upload a
photo yet — only the read path is exposed. See guide 10.

---

## 2. Social: likes, comments, sharing

#### Likes

- One like per `(target, user)`; target types `recipe` and `comment`.
- A persisted per-target counter is updated in the same transaction as the like
  row and can never drop below zero (`reconcileLikeCount` repairs drift).
- `like`, `unlike`, `toggleLike`, `isLiked`, `getLikeCount`, `listLikes`,
  `listUserLikes`.

#### Comments

- Target types: `recipe`, `collection`, `submission`.
- **Exactly one reply level.** `MAX_COMMENT_DEPTH = 1`: a reply may point at a
  top-level comment, never at another reply.
- `body` required, **≤ 4 000 characters** (`BODY_TOO_LONG`).
- **Soft deletion:** the row stays as a tombstone with the author's text cleared;
  the tombstone is returned only to moderators.
- Permissions: an author may edit/delete their own comment; moderators may delete
  any comment. Moderator roles recognised here: `super_admin`, `admin`,
  `content_admin`, `moderator`.
- `createComment`, `editComment`, `deleteComment`, `getComment`, `listComments`,
  `countComments`, `listUserComments`.

#### Share payloads

`src/server/domain/social/share.ts` builds one canonical payload used by the web
share sheet, Open Graph scrapers and messaging apps:

- `buildSharePayload(input)` / `buildRecipeSharePayload(subject, options)`.
- The canonical URL always carries the explicit locale prefix (`/en/...` or
  `/fa/...`); the locale is never inferred from the visitor's country.
- Channel intent links: `x`, `facebook`, `telegram`, `whatsapp`, `linkedin`,
  `email`, `pinterest`.
- Includes `openGraph`, `twitter`, ready-to-render `metaTags`, the resolved
  image and a default hashtag set (`Cookella,cooking,recipe`).
- `lang` / `direction` follow the locale (`fa` → `rtl`).

**Status: library only.** No `/api/social` route, no comment component, no page.

---

## 3. Creator profiles, following and stats

Code: `src/server/repositories/creator.repository.ts` (no route, no page).

- **Profile:** `user_id` (key), `display_name`, `bio`, `avatar_url`, `links_json`,
  `status` `active` | `hidden`.
  Lifecycle helpers: `upsertProfile`, `getProfile`, `getPublicProfile`,
  `listPublicCreators`, `setProfileStatus`, `hideProfile`, `restoreProfile`,
  `deleteProfile`.
- **Following:** `creator_follows` with a primary key of
  `(follower_user_id, creator_user_id)` — idempotent follows, and a CHECK that
  forbids following yourself (`CANNOT_FOLLOW_SELF`). Unfollow removes the row.
  `getFollowerCount`, `listFollowers`, `listFollowing`.
- **Published-recipe projection:** `creator_published_recipes` with
  `status` `draft` | `published` | `archived`; drives the published-recipe count
  and per-recipe ratings.
- **Ratings:** `creator_recipe_ratings` holds the per-user `food_rating` and
  `tutorial_rating` (each 1–5, either may be null) used to aggregate exact
  averages.
- **Cooking results:** `creator_cooking_results` — `rating` 1–5, `note`,
  `photo_url`, `visibility` `visible` | `hidden`, `cooked_at`. Powers the
  "recent cooking results" section; `setCookingResultVisibility` and
  `deleteCookingResult` are the moderation handles.

---

## 4. User-submitted recipes and the editorial state machine

### 4.1 States

Canonical states (`domain/workflow/publication-workflow.ts`, mirrored by
`submissions.status` and `recipes.status` CHECK constraints):

```
draft → submitted → under_review → changes_requested → submitted  (loop)
                                  → approved → published
                                  → rejected → archived
published / rejected / archived are terminal (published and rejected only archive)
```

Default transition table (administrators can rewire it, see guide 10):

| From | Allowed next |
| --- | --- |
| `draft` | `submitted`, `archived` |
| `submitted` | `under_review`, `rejected`, `archived` |
| `under_review` | `changes_requested`, `approved`, `rejected`, `archived` |
| `changes_requested` | `submitted`, `archived` |
| `approved` | `published`, `rejected`, `archived` |
| `published` | `archived` |
| `rejected` | `archived` |
| `archived` | — |

The eight-state set cannot grow or shrink: admins may relabel, reorder, disable
and rewire transitions, but not invent or delete a state.

### 4.2 What a submission is

`submissions` (migration 0003): `user_id`, optional `recipe_id`, `title`,
`notes`, `status`, `assigned_editor_id`, `editor_notes`, `ai_assisted`,
`ai_review_status` (`none` | `pending` | `reviewed` | `rejected`), and the
timestamps `submitted_at`, `reviewed_at`, `published_at`.

### 4.3 Who may do what

Every moderator action requires the `workflow.write` permission, held by
`moderator`, `editor`, `content_admin` and `super_admin`. `translator` has
`workflow.read` only. `support`, `creator_manager`, `user`, `creator` and
unknown roles get `403 FORBIDDEN` (or `401 UNAUTHORIZED` when anonymous) before
any SQL runs.

| Action | Route (`POST`) | Body | Legal transition |
| --- | --- | --- | --- |
| Assign reviewer | `/api/moderation/submissions/:id/assign-reviewer` | `{ reviewerId, note? }` | `submitted → under_review` (or reassign while `under_review`) |
| Request changes | `/api/moderation/submissions/:id/request-changes` | `{ reason }` (required) | `under_review → changes_requested` |
| Approve | `/api/moderation/submissions/:id/approve` | `{ note? }` | `under_review → approved` |
| Reject | `/api/moderation/submissions/:id/reject` | `{ reason }` (required) | `submitted`/`under_review`/`approved → rejected` |
| Publish | `/api/moderation/submissions/:id/publish` | `{ note? }` | `approved → published` |
| Archive | `/api/moderation/submissions/:id/archive` | `{ note? }` | any non-archived state → `archived` |

Read endpoints:

```
GET /api/moderation/submissions?status=&limit=&offset=
GET /api/moderation/submissions/:id      (submission + latest assignment + full assignment history)
```

### 4.4 Side effects of every action

In one savepoint:

1. The submission **and its linked recipe** move through the workflow
   (`submissions.status`, `submitted_at`, `reviewed_at`, `published_at`,
   `editor_notes`).
2. The reviewer assignment is appended to `submission_reviewer_assignments`
   (reviewer, `assigned_by`, `assigned_at`) and mirrored to
   `submissions.assigned_editor_id`.
3. A localised **in-app notification** is created for the submitter in their
   `preferred_language` (`en` or `fa`).
4. An action-specific `audit_log` entry (`moderation.<action>`) is written next
   to the underlying `workflow.transition` entry.

Failure mode: an edge the stored workflow graph does not allow (or a disabled
state) returns **409 `ILLEGAL_TRANSITION`** with
`details: { workflowCode: "INVALID_TRANSITION" | "STATE_DISABLED", from, to }`
and leaves the database untouched. Other codes: 401 `UNAUTHORIZED`, 403
`FORBIDDEN`, 404 `NOT_FOUND`, 405 `METHOD_NOT_ALLOWED`, 422 `VALIDATION_ERROR`.

### 4.5 AI-assisted preparation (human review mandatory)

`src/server/domain/submissions/ai-assist.ts` — `generateSubmissionSuggestions`
(alias `analyzeSubmission`), `applyAcceptedHunks` (alias
`applySubmissionHunks`), `listPendingHunks`, `fingerprintSubmission`.

It produces a **structured diff of discrete, individually reviewable hunks**:

| Kind | What it proposes |
| --- | --- |
| `wording` | copy-editing of titles, descriptions, steps and tips (whitespace, terminal punctuation) |
| `structure` | step durations stated in text but missing as data; safety tips that belong in the safety-notes field |
| `missing-ingredient` | ingredients mentioned in the method but absent from the structured ingredient list |

Hard guarantees (PRD §19 — AI must not silently change culinary meaning):

1. Generating suggestions **never mutates or applies anything**. The proposal
   carries its own frozen copy of the original draft; every hunk is marked
   `autoApply: false` and `requiresHumanReview: true`.
2. `applyAcceptedHunks()` is the only thing that produces edited content, and it
   applies **exactly the hunk ids the human accepts**. Everything else is
   reported as discarded.
3. A missing ingredient is appended **only** when its own hunk is accepted.
4. Hunks are applied with a strict `before` guard: two overlapping accepted hunks
   raise a conflict (`HUNK_CONFLICT`) instead of overwriting text.
5. Unknown hunk ids raise `UNKNOWN_HUNK`; bad input raises `INVALID_INPUT`.
6. The module is deterministic, synchronous, dependency-free and offline: no
   network, no provider, no clock, no randomness. Provider marker:
   `AI_ASSIST_PROVIDER = 'local-deterministic'`.

### 4.6 What a contributor must know

- A submission starts as a **draft**; only `draft → submitted` (or `archived`)
  is possible from there.
- If an editor requests changes, your draft returns to **`submitted`** after you
  address the feedback — the loop is `changes_requested → submitted →
  under_review`.
- Rejection is permanent apart from archiving; there is no "reopen" edge.
- Publishing is a **separate** step after approval.
- Every editorial action sends you an in-app notification in your preferred
  language.
- AI editing suggestions are optional and never applied without your explicit
  acceptance of each hunk.
- **Gap:** there is no contributor-facing API or page to create/edit/submit a
  submission (`POST /api/submissions` does not exist), and no upload endpoint for
  photos. Drafts and submissions are currently created directly in SQLite or by
  the seed script.

---

## 5. Reporting and the moderation queue

Code: `domain/moderation/report-{routes,queue,strings}.ts`,
`repositories/report.repository.ts`. Mounted under `/api/moderation/reports`.

### 5.1 Filing a report (any signed-in user)

```
POST /api/moderation/reports
{ "targetType": "recipe", "targetId": 42,
  "reason": "wrong_instructions", "details": "step 3 says 20 minutes, should be 2" }
```

- `targetType` ∈ `recipe`, `review`, `comment`, `submission`, `user`, `collection`.
- `reason` ∈ `wrong_instructions`, `missing_ingredient`, `spam`, `abuse`,
  `copyright`, `safety`, `inaccurate_allergen`, `other`.
- `details` optional, **≤ 2 000 characters**.
- Severity is derived from the reason: `safety` → critical;
  `inaccurate_allergen`/`abuse`/`copyright` → high;
  `wrong_instructions`/`missing_ingredient` → medium; `spam`/`other` → low.
- **Duplicates collapse:** a second report by the same reporter on the same target
  reuses the row (same id), increments `reportCount`, raises severity to the
  higher of the two, keeps the original text/time, and reopens a
  resolved/dismissed row to `open`. Response is 201 for a new report, 200 with
  `collapsed: true` for a duplicate.

### 5.2 Working the queue (moderators: `workflow.write`)

```
GET /api/moderation/reports?status=&targetType=&targetId=&reason=&severity=
                           &minSeverity=&reporterId=&escalated=&limit=&offset=
GET /api/moderation/reports/:id
POST /api/moderation/reports/:id/resolve   { "action": "...", "note": "..." }
```

- Active queue = `open` + `reviewing`, ordered by severity (critical first) then
  oldest first. `status` also accepts `resolved`, `dismissed`, `all`.
- `limit` is capped (200 for the queue) and `offset` must be a non-negative
  integer.
- Resolution actions: `dismiss`, `hide_content`, `warn_user`, `escalate`.
  Terminal reports cannot be resolved again (`REPORT_ALREADY_RESOLVED`, 409);
  escalating keeps the report in the active queue at critical severity with
  `escalated = true` until someone resolves it.
- Each resolution writes `report.<action>` to `audit_log` and a localised
  `moderation_outcome` notification to the reporter; `warn_user` also notifies
  the content author.
- Hiding is real: recipe → `archived` + `deleted_at`; review → `hidden`;
  comment → tombstoned; submission → `archived`; user → `suspended`;
  collection → private. Hidden rows disappear from public queries but stay
  visible and flagged for moderators.
- Error mapping: 401/403/404/405/409/422 with the typed `ReportError` code
  (e.g. `TARGET_NOT_FOUND`, `REPORT_NOT_FOUND`).

### 5.3 Spam and rate limits

`src/server/domain/security/spam.ts` evaluates three signals and quarantines
instead of silently dropping: `link_density`, `repeat_submission`,
`posting_velocity`. Defaults: 2 links minimum before density can fire, link
density ≥ 0.2, hard cap at 6 links, identical-content window 24 h (first repeat
flags, threshold 1), velocity window 10 min with at most 3 prior items of the
same type. Flagged items go to the moderation quarantine queue as
`quarantined`; the author's content log is always updated.

**Honest status:** `SpamGuard`, `evaluateSpamHeuristics` and the `comment`,
`submission` and `ai` rate-limit buckets exist and are unit-tested, but **no
route charges them today** — there is no comment or submission route to protect.
The only limiter actually wired is on the auth routes (guide 08). There is no
dedicated per-reporter rate limit on `POST /api/moderation/reports` either.

---

## 6. Notifications

`repositories/notification.repository.ts` + the moderation routes:

```
GET  /api/moderation/notifications?limit=&type=&unreadOnly=true
POST /api/moderation/notifications/:id/read
```

- Available to **any authenticated user**, scoped to their own notifications.
- Types: `account_verification`, `password_recovery`, `subscription`,
  `submission_status`, `moderation_outcome`, `comment`, `follow`, `system`,
  `digest`.
- Channels: `in_app`, `email`. Only `in_app` rows are produced in practice;
  there is no mail transport (see `local_outbox`, guide 08).

**Status: API only, no page.**

---

## 7. Contributor checklist

1. Register and confirm your account (guide 08).
2. Prepare the recipe: title, structured ingredients (name, quantity, unit,
   category), ordered steps with optional durations/tips/safety notes.
3. Run AI suggestions if you want copy-editing; accept each hunk explicitly —
   nothing changes silently.
4. Submit the draft (`draft → submitted`).
5. Watch your in-app notifications. If changes are requested, address them and
   resubmit (`changes_requested → submitted → under_review`).
6. After approval the editors publish (`approved → published`); an approved
   recipe is not automatically public.
7. Ask for corrections later by filing a report on the recipe
   (`wrong_instructions` / `missing_ingredient` / `inaccurate_allergen`).

## 8. What you cannot do yet

- No contributor route/page for submissions, drafts or submission status.
- No HTTP route for reviews, ratings, cooking-success reports, likes, comments,
  creator profiles/following, or uploads.
- No moderator/admin UI; every moderation action is an API call.
- No email delivery — notifications are in-app only; recovery codes sit in
  `local_outbox`.
- Spam heuristics and the comment/submission rate-limit buckets are not wired to
  any route.
