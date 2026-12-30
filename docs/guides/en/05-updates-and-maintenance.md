# Cookella — Updates and Maintenance

> **Update (commit `2dc55c0` on `orchestrator/run-3qj038s6`):** the delivery blockers described in this guide are fixed — `npm test` 718/718, `npx tsc --noEmit` 0 errors, `npm run build` runs the PWA step and `next build`, and a smoke run returns 200 for `/en`, `/fa`, `/en/countries`, `/fa/categories`, `/en/search`, `/en/recipes/ghormeh-sabzi`, `/robots.txt`, `/sitemap.xml` with `<html lang="fa" dir="rtl">`. Where a section below still calls a P0 gap open, read it as the finding that has since been closed; the full list and the remaining gaps are in `00-qa-code-review.md` → *Resolution status*.


Companion to `02-deployment-linux.md`. That document describes the host (user `cookella`,
`/opt/cookella`, data in `/var/lib/cookella`, systemd unit `cookella`, nginx + TLS). This one
covers what happens after the first deploy: how updates arrive, the safe apply sequence, the
rollback path, and the routine maintenance work.

> **Read this first:** the PR as delivered does not build or start (missing
> `src/app/layout.tsx`, 270 `tsc` errors,
> `npm run build` not running `next build`, `npm start` still the scaffold stub, PWA icons
> untracked, 194 committed `.npm/_cacache` files, missing `/en` and `/fa` homepages). Fix those
> before planning any release cadence. Details and the fix list are in
> `02-deployment-linux.md` § "Before you deploy: known gaps in the current delivery".

Verified commands this document relies on (do not invent flags — these are the only ones the
scripts accept):

| Command | Flags | Behaviour |
| --- | --- | --- |
| `npm run db:migrate -- [--db <path>]` | `--db` | Applies pending `.sql` files from `src/db/migrations/` in ascending filename order, one transaction each, checksummed; honours `COOKELLA_DB`. |
| `npm run seed -- [--db <path>] [--dry-run]` | `--db`, `--dry-run` | Applies pending migrations, then upserts the sample catalogue and demo accounts. `--dry-run` writes nothing. |
| `npm run backup -- [--db <path>] [--dir <path>]` | `--db`, `--dir` | `VACUUM INTO` snapshot + `PRAGMA integrity_check`; JSON report; non-zero exit on failure. |
| `npm run restore -- <backup-file> [--db <path>]` | `--db` (or `--backup <file>`) | Integrity-checks, stages beside the target, atomically swaps, removes stale `-wal`/`-shm`/`-journal`. |
| `npm run pwa:build` | none (script also accepts `--out`, `--quiet`) | Regenerates manifests, icons, `sw.js`, `pwa-build.json` deterministically. |
| `npm run build` | none | Currently only runs the PWA build; the target state chains a real `next build`. |

There is **no** `down`/`down:migrate`, no retention flag for backups, and no upload-cleanup
command. Anything not on this list does not exist in the repo.

---

## 1. How updates arrive

- Work happens on branches in `github.com/ehssanehs/cookella` as PRs (the orchestrator opens one
  per change set; PR #1 is the delivery branch `orchestrator/run-3qj038s6`). Requirements live
  in `docs/COOKELLA-PRODUCT-REQUIREMENTS.md`; `README.md` is the functional reference.
- The server deploys **merged `main` (or a reviewed, tagged commit)** — never a PR branch, and
  never hand-edited files. A hotfix applied on the host is lost on the next pull and makes the
  deployed tree diverge from the reviewed commit.
- Every deploy should arrive with: the commit SHA, the PR/release notes, and a note on whether
  it adds a migration (`src/db/migrations/000N_*.sql`) or changes `public/` assets.
- If the release notes are per-PR (no `CHANGELOG.md` exists in the repo yet), record the SHA and
  a one-line summary in `CHANGELOG.md` as part of the PR — see §12.

---

## 2. Pre-update: backup, record the current state

Do this for every release, including "tiny" ones.

```bash
cd /opt/cookella

# 1. Which commit is live?
sudo -u cookella git rev-parse HEAD | sudo tee /var/lib/cookella/PREVIOUS_COMMIT

# 2. Full backup of the database (VACUUM INTO; safe while the app is running)
sudo -u cookella npm run backup -- --db /var/lib/cookella/cookella.db --dir /var/lib/cookella/backups

# 3. Remember the snapshot name you will roll back to
ls -lt /var/lib/cookella/backups | head -5
```

Notes:

- The snapshot is consistent while the service is running; `VACUUM INTO` includes pages still
  in the WAL. No need to stop the app for the backup itself.
- Uploads are not included (see §9). If a release might touch uploads and you need a full
  restore point, also `rsync -a /var/lib/cookella/uploads/ /var/lib/cookella/uploads.pre-<sha>/`.
- Also capture `git diff --stat <PREVIOUS_COMMIT> <new-sha> -- src/db/migrations` once you have
  fetched: any changed file there means rollback will need the snapshot from step 2.

---

## 3. Apply the update

```bash
cd /opt/cookella

# 1. Fetch and check out the release commit
sudo -u cookella git fetch --all --tags
sudo -u cookella git checkout <release-sha>
# or, tracking main: sudo -u cookella git pull --ff-only

# 2. Remove the committed npm cache if the release still ships .npm/
sudo -u cookella rm -rf .npm

# 3. Dependencies exactly as locked
sudo -u cookella npm ci

# 4. Schema
sudo -u cookella npm run db:migrate

# 5. Build PWA assets, then the Next app
sudo -u cookella npm run pwa:build
sudo -u cookella npm run build

# 6. Restart and watch the boot
sudo systemctl restart cookella
sleep 3
systemctl is-active cookella
journalctl -u cookella -n 50 --no-pager
```

Order matters: migrate before build/start so the code never runs against an older schema; build
before restart so the new server starts on the new output. `npm ci` runs **without**
`NODE_ENV=production` (see the deployment guide §5) — the build needs `typescript` and
`@types/*`, which are devDependencies.

Do not use `git worktree`, `git clean -fdx`, or `rsync --delete` inside `/opt/cookella`:
`data` is an untracked symlink to `/var/lib/cookella` and `git clean -fd` removes it (the data
itself stays on the volume; you then have to recreate `ln -s /var/lib/cookella /opt/cookella/data`,
and uploads/backups look empty until you do).

---

## 4. Migrations: forward-only

The runner in `src/lib/db/migrator.ts` enforces, before executing any SQL:

- **Checksum immutability** — if an already-applied `.sql` file's content changed, the run fails
  with `MIGRATION_CHECKSUM_MISMATCH`. Migrations are immutable; add a new one.
- **Ascending order** — a new file sorting before an applied version fails with
  `MIGRATION_OUT_OF_ORDER`. Name new files `0009_…`, `0010_…`, i.e. continue the sequence in
  `src/db/migrations/` (currently `0001`–`0008`).
- **No missing files** — an applied version whose file disappeared fails with
  `MIGRATION_FILE_MISSING`.
- **Per-migration transaction** — a failing migration rolls back completely and leaves no
  `schema_migrations` row for that version; earlier successful migrations stay applied.

Consequences for operations:

- Never edit or renumber an applied migration to "fix" it. Write `0009_…sql` instead.
- Never run migrations against a database the code is still writing to *while* changing the
  schema (the runner takes `BEGIN IMMEDIATE`, but app writes can still fail on a mid-migration
  shape); run `db:migrate` with the new code checked out and before restarting the service, or
  stop the service first for long migrations.
- There is no down migration. To go back past a schema change you must restore the pre-update
  snapshot (§7).

Verify after running:

```bash
cd /opt/cookella && sudo -u cookella npm run db:migrate   # second run: applied = [], skipped = 0001..000N
```

---

## 5. Re-seeding is idempotent — with two production traps

`npm run seed` applies pending migrations and upserts the sample catalogue keyed by stable
slugs/codes/e-mails. A second run reports `inserted: 0, updated: 0, unchanged: N` for the
seeded rows, so it is safe to repeat. Safe does **not** mean harmless:

1. **It resets the demo accounts.** The seed upsert writes `status: 'active'` and the seeded
   `password_hash` for every `@cookella.example` account. If you hardened production by
   suspending them (deployment guide §7), re-running seed **re-activates six accounts with
   published passwords** (including `admin@cookella.example` / `CookellaAdmin!2026`). Re-run the
   suspend statement immediately after any seed, or do not seed production at all.
2. **It re-creates seeded rows you deleted.** Upserts are keyed by slug/e-mail; a row you
   removed on purpose is inserted again. User-generated content (accounts you created, reviews,
   cookbooks, shopping lists, uploads) is untouched.

So: on production, prefer `npm run db:migrate` only. If you do need the catalogue, dry-run
first and inspect counts, then re-apply the suspend statement:

```bash
cd /opt/cookella
sudo -u cookella npm run seed -- --dry-run          # report only, writes nothing
sudo -u cookella npm run seed
# then re-suspend the demo accounts (same statement as the deployment guide)
```

`--dry-run` is **not** a pure read: it runs the full seed inside a transaction and rolls the
*data* changes back, but pending **schema migrations are still applied** so the report can be
produced against an empty database. Run `db:migrate` first and the dry-run touches nothing but
the report. Either way, complete migrations before the dry-run so the counts reflect the real
schema.

---

## 6. PWA rebuild and the service-worker cache version

Always run `npm run pwa:build` on the server after checking out a release: it regenerates
`public/manifest*.webmanifest`, `public/icons/*.png`, `public/sw.js` and `public/pwa-build.json`
from the new source.

What actually changes the cache:

- `sw.js`'s cache version is the first 12 hex chars of a SHA-256 over
  `SERVICE_WORKER_TEMPLATE_VERSION`, the precache URL list, and the **contents of those
  precached files** under `public/`. It is deterministic and has no timestamp.
- The Next build id is **not** an input. A release that only changes React/TS/route code
  produces byte-identical `sw.js` — `cacheVersion` stays the same, browsers do not reinstall the
  worker, and `activate` does not delete old caches.
- Practical effect: navigations are network-first, so HTML updates immediately anyway. The stale
  part is only the precached shell (`/offline.html`, PWA CSS/JS, icons, manifests) and the
  runtime-cached recipe pages. They refresh when their URLs are re-fetched or when the version
  changes.
- If a release needs a forced rollover, the correct fix is a repo change: either alter a
  precached file (e.g. `public/styles/pwa.css`) or bump `SERVICE_WORKER_TEMPLATE_VERSION` in
  `src/server/pwa/service-worker.ts`. Do not hand-edit `public/sw.js` — it is generated and
  committed, so the edit is lost on the next build.

Check after deploying:

```bash
cd /opt/cookella
sudo -u cookella grep -m1 cacheVersion public/pwa-build.json
```

Confirm nginx is not caching `/sw.js` (deployment guide §10 sets
`Cache-Control: no-cache, max-age=0, must-revalidate`). The worker calls `skipWaiting()` on
install, so a changed `sw.js` takes over on the next page load; a client that still has an old
worker can be cleared with one hard reload.

---

## 7. Restart, smoke checks, rollback

### 7.1 Restart

```bash
sudo systemctl restart cookella
sleep 3 && systemctl is-active cookella
journalctl -u cookella -n 50 --no-pager
```

Do not use `systemctl reload`: `Type=simple` services have no reload action; the process must
restart so the new `.next` build and the checked-out code take effect.

### 7.2 Post-deploy smoke checks

```bash
# service + loopback
systemctl is-active cookella
curl -sS -o /dev/null -w 'root %{http_code}\n' http://127.0.0.1:3000/
curl -sS -o /dev/null -w 'en   %{http_code}\n' http://127.0.0.1:3000/en
curl -sS -o /dev/null -w 'fa   %{http_code}\n' http://127.0.0.1:3000/fa

# public + TLS
curl -sSI https://cookella.example.com/en | head -3
curl -sS  https://cookella.example.com/fa | grep -o 'dir="rtl"' | head -1

# API still behaves (auth required / validation)
curl -sS -o /dev/null -w 'api %{http_code}\n' https://cookella.example.com/api/cookbook
curl -sS -o /dev/null -w 'login-form %{http_code}\n' https://cookella.example.com/en/login
curl -sS -o /dev/null -w 'icon %{http_code}\n' https://cookella.example.com/icons/icon-192.png
curl -sS -o /dev/null -w 'sw   %{http_code}\n' https://cookella.example.com/sw.js

# data + backups + errors
ls -lt /var/lib/cookella/backups | head -3
journalctl -u cookella -p err --since "10 minutes ago" --no-pager
```

Then check by hand: sign in, open a recipe, cook mode, a shopping list, and the admin area.
Only then declare the release done. If a check fails, decide quickly between "fix forward" and
"roll back" — do not restart repeatedly hoping for a different result.

### 7.3 Rollback

**If the release changed no migration** — code-only rollback:

```bash
sudo systemctl stop cookella
cd /opt/cookella
sudo -u cookella git checkout <previous-sha>
sudo -u cookella npm ci
sudo -u cookella npm run pwa:build && sudo -u cookella npm run build
sudo systemctl start cookella
```

The database is left alone: the old code runs against the newer schema. That works when the
migration was additive; if the new code renamed or dropped a column the old code reads, go to
the snapshot path.

**If the release changed the schema** — restore the pre-update snapshot as well:

```bash
sudo systemctl stop cookella

cd /opt/cookella
sudo -u cookella git checkout <previous-sha>
sudo -u cookella npm ci
sudo -u cookella npm run pwa:build && sudo -u cookella npm run build

# pre-update snapshot taken in §2
sudo -u cookella npm run restore -- /var/lib/cookella/backups/cookella-<timestamp>.db \
  --db /var/lib/cookella/cookella.db

sudo systemctl start cookella
sleep 3 && systemctl is-active cookella
```

Rollback caveats:

- **There is no down migration.** Restoring the snapshot is the only supported way to undo a
  schema change, and it discards every write made after the snapshot (registrations, reviews,
  cookbooks, uploads rows). Announce that data loss window before restoring, and take a backup
  of the *current* state first so you can salvage rows later:
  `sudo -u cookella npm run backup -- --db /var/lib/cookella/cookella.db --dir /var/lib/cookella/backups`.
- `npm run restore` requires the service to be stopped; open connections keep the old inode.
- After restoring an older database with the older code, do **not** run `db:migrate` (it would
  re-apply the migrations you are rolling back). Only migrate when moving forward again.
- If the rollback cannot be done (missing snapshot, corrupt file), `npm run restore` fails
  without touching the live database — the site stays down rather than corrupt. Read the error
  code (`RESTORE_BACKUP_NOT_FOUND`, `RESTORE_BACKUP_CORRUPT`, `RESTORE_FAILED`).

---

## 8. Dependency hygiene

```bash
cd /opt/cookella
sudo -u cookella npm outdated
sudo -u cookella npm audit              # includes devDependencies
sudo -u cookella npm audit --omit=dev   # runtime surface only
```

Rules:

- The repo pins exact versions (`next 16.5.3`, `react 19.3.1`, `react-dom 19.3.1`,
  `typescript 7.1.2`, `@types/node 26.6.12`, `@types/react 19.3.4`) and commits
  `package-lock.json`. Keep it that way: change a version in `package.json` in a PR, regenerate
  the lock with `npm install`, review the lock diff, and deploy with `npm ci`. Never
  `npm install <pkg>@latest` on the server — the running code is whatever `package-lock.json`
  pinned.
- `npm audit fix` may rewrite the lock; run it in a branch and let tests + a type check decide.
  `npm audit fix --force` performs major upgrades that `package.json` no longer pins — treat it
  as a manual upgrade, never as a deploy step.
- Do not use `npm update` on the host. Do not commit `node_modules/`.
- The 194 `.npm/_cacache` files committed in PR #1 should be removed from the repo
  (`git rm -r --cached .npm && rm -rf .npm`, add `.npm/` to `.gitignore`). Until then, every
  checkout carries them and `npm ci` may try to read a stale cache; `rm -rf .npm` after
  checkout is the workaround (deployment guide §4).
- A weekly `npm outdated` review plus a monthly `npm audit` triage is enough for this stack (three
  runtime dependencies).

---

## 9. Data retention

### 9.1 Database

- Live file: `/var/lib/cookella/cookella.db`, plus `-wal` and `-shm` sidecars while running.
  WAL files can grow; they are checkpointed by SQLite. A backup does not shrink them.
- Snapshots: `/var/lib/cookella/backups/cookella-<timestamp>.db`. Retention is your cron's job
  (deployment guide §14 keeps 14 days). Add an offsite copy if the data matters:
  `rsync -a /var/lib/cookella/backups/ backup@offsite:/srv/cookella-backups/`.
- The seed catalogue, demo accounts and runtime config live in the same file, so an offsite
  snapshot is also your only recovery path for accidental config edits (every admin write is
  audited in `audit_log`, which helps to reconstruct "what changed").

### 9.2 Uploads

- Path: `/var/lib/cookella/uploads/<kind>/<yyyy>/<mm>/<uuid>.<ext>`; served only through
  `GET|HEAD /api/uploads/<storage-key>`; 5 MiB per file (8 MiB for AI recognition inputs);
  type/extension/magic-byte validated, HTML/JS/SVG impossible.
- Metadata rows live in `upload_attachments` (`storage_key`, `url`, `owner_id`, `size_bytes`,
  `created_at`). Reviews reference them through `photo_attachment_id`.
- **There is no automatic cleanup.** Nothing deletes files or rows on a schedule. If you need a
  retention policy, implement it deliberately:
  1. back up the database first,
  2. find files with no row:
     `find /var/lib/cookella/uploads -type f -mtime +180` and compare with
     `SELECT storage_key FROM upload_attachments;` (dump the keys to a file and diff — do not
     script a blind delete),
  3. delete files and rows for the expired window, keeping a copy of the deleted set.
- Uploads are **not** in the SQLite snapshot. Back them up separately (rsync, or archive
  `uploads/` alongside the DB snapshot) so a restore does not leave dangling `upload_attachments`
  rows pointing at missing files.

### 9.3 Backups retention

Suggested schedule: 14 daily snapshots, one weekly kept for 8 weeks, and one offsite copy. The
cron in the deployment guide deletes `cookella-*.db` older than 14 days. Verify the
`cookella-*` name pattern is what your `find` matches (it is the script's
`BACKUP_FILENAME_PREFIX` + timestamp + `.db`). Never let retention delete the snapshot you would
roll back to.

---

## 10. Monitoring

```bash
# Service state and recent errors
systemctl is-active cookella
journalctl -u cookella -p err --since "24 hours ago" --no-pager | tail -50
journalctl -u cookella -n 200 --no-pager

# Port and connections
ss -ltnp | grep 127.0.0.1:3000

# Disk (the data volume is the one that fills up: DB + WAL + uploads + backups)
df -h /var/lib/cookella
du -sh /var/lib/cookella/cookella.db* /var/lib/cookella/uploads /var/lib/cookella/backups
ls -l /var/lib/cookella/cookella.db*

# Backup freshness (should be < 24h old)
ls -lt /var/lib/cookella/backups/*.db | head -3

# TLS renewal (distro timer; verify the dry run)
systemctl list-timers --all | grep -i certbot
sudo certbot renew --dry-run
```

Lightweight external-free alerting with cron:

```cron
*/5 * * * * root curl -fsS -o /dev/null --max-time 5 http://127.0.0.1:3000/ || logger -t cookella-health "health check failed"
```

(`/` answers 307 on the target state; `curl -f` treats any 2xx/3xx as success. If you prefer a
body check, use `/en` and assert `200`.)

Alert thresholds worth wiring to whatever monitors you have: backups older than 26 hours, free
space below 15% on the data volume, `journalctl -u cookella -p err` non-empty after a deploy,
nginx 502 rate above zero.

---

## 11. Migrating the database path (`COOKELLA_DB`)

Never `mv` a live SQLite file and leave its `-wal` behind — you would lose committed
transactions still in the log. Two supported methods:

**Preferred — snapshot, move the snapshot, switch the env var.**

```bash
# 1. Stop the writer
sudo systemctl stop cookella

# 2. Consistent single-file snapshot of the old location (includes WAL content)
cd /opt/cookella
sudo -u cookella npm run backup -- --db /var/lib/cookella/cookella.db --dir /var/lib/cookella/migrate

# 3. Put the snapshot where the new path expects it
sudo install -d -o cookella -g cookella -m 750 /var/lib/cookella/new
sudo -u cookella mv /var/lib/cookella/migrate/cookella-<timestamp>.db /var/lib/cookella/new/cookella.db
sudo -u cookella chmod 640 /var/lib/cookella/new/cookella.db

# 4. Point the app (and every script) at the new file
sudo sed -i 's|^COOKELLA_DB=.*|COOKELLA_DB=/var/lib/cookella/new/cookella.db|' /etc/cookella/cookella.env

# 5. Migrate (no-op if already current) and start
sudo -u cookella npm run db:migrate
sudo systemctl restart cookella
sleep 3 && systemctl is-active cookella
```

**Alternative — stop, then move all files together.** With the service stopped, move
`cookella.db`, `cookella.db-wal` and `cookella.db-shm` (if present) to the new directory in one
operation (`mv old/cookella.db* new/`), then update `COOKELLA_DB`. Moving the sidecars with the
file preserves uncheckpointed transactions; moving the `.db` alone does not.

Follow-up checks:

- `db:migrate` after the move confirms the new path is readable and current (it prints
  `database: <new path>`).
- `backup` and `restore` take `--db` (and `--dir`); cron entries and any scripts must be updated
  too, otherwise a backup will keep snapshotting the old, now-stale file. Grep for the old path:
  `grep -rn 'cookella.db' /etc/cron.d /etc/cookella /etc/systemd/system /opt/cookella/scripts`.
- Keep the old file until the new path has served traffic for a day; then delete it (and its
  sidecars) deliberately.
- Uploads are a separate path (`/opt/cookella/data/uploads` via the symlink) and are not
  affected by `COOKELLA_DB`.

---

## 12. Security patching cadence

| Cadence | Action |
| --- | --- |
| Automatic / weekly | OS security updates: `sudo apt-get update && sudo apt-get upgrade`, or enable `unattended-upgrades` for the security pocket. Patching Node and nginx only when the running site is not mid-deploy. |
| Weekly | `npm outdated`; skim `npm audit` and fix criticals via a PR. Check `journalctl -u cookella -p err`, backup freshness, disk space. Verify `certbot renew --dry-run`. |
| Monthly | Full `npm audit` triage (including devDependencies), nginx/Node minor upgrades on a staging copy, review `audit_log` for unexpected admin activity. |
| Quarterly | Node major review (stay on the current LTS line), dependency refresh PR, restore drill: restore the newest snapshot into a scratch path and run the test suite against it. |
| Per release | Any dependency, Node or nginx change arrives as a PR with `npm test`, `npx tsc --noEmit` and `npm run build` green, and is deployed with the sequence in §3. |

Hardening note: production must not keep the seeded demo accounts active (§5), the site is
HTTPS-only (session cookies are `Secure`), and `127.0.0.1:3000` is never exposed (deployment
guide §11).

---

## 13. Release checklist (PR / CHANGELOG based)

There is no `CHANGELOG.md` in the repo yet — add one and require an entry per release. Keep
entries short: date, commit/PR, what changed, whether a migration ran, whether `public/` assets
changed, rollback snapshot name.

**Before merge (author + reviewer)**

- [ ] PR touches `docs/COOKELLA-PRODUCT-REQUIREMENTS.md` scope only as agreed; no out-of-scope
      work (e.g. AI cooking videos, which are explicitly deferred).
- [ ] `npm test` passes locally (the delivered tree had 715 tests / 1 failing on the missing
      `public/icons/icon-192.png`; `npm run pwa:build` first).
- [ ] `npx tsc --noEmit` is clean.
- [ ] `npm run pwa:build` then `npm run build` (real `next build`) succeed.
- [ ] If migrations were added: new file only (`000N_…`), no edits to `0001`–`0008`, reviewed
      for destructive `DROP`/`ALTER`, and the migration applies to a copy of production data.
- [ ] If `public/` changed: icons/manifests/sw.js regenerated and committed where they are
      tracked (or the build produces them in CI).
- [ ] No `.npm/`, no `data/`, no `node_modules/`, no `.next/` committed.
- [ ] Release note written: SHA, summary, migration yes/no, rollback snapshot to use.

**On the host (deployer)**

- [ ] Pre-update backup taken and its filename recorded (`PREVIOUS_COMMIT` written too).
- [ ] `git checkout <sha>` + `npm ci` + `rm -rf .npm` if present.
- [ ] `npm run db:migrate` shows either `applied: []` or the expected new file(s).
- [ ] `npm run pwa:build` then `npm run build` succeeded; `pwa-build.json` `cacheVersion`
      recorded (changed or deliberately unchanged).
- [ ] `systemctl restart cookella` → `is-active` = `active`; `journalctl -p err` clean.
- [ ] Smoke checks from §7.2 pass, plus one manual signed-in walk-through.
- [ ] Backups: a fresh snapshot exists and is newer than the deploy.
- [ ] CHANGELOG/release notes updated with the deployed SHA and date.

**If anything fails**

- [ ] Roll back per §7.3; record which step failed in the PR/issue; do not leave the host with
      a half-applied deploy.
