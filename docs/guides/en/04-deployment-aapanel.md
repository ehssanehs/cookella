# 04 — Deploying Cookella on aaPanel

> **Update (commit `2dc55c0` on `orchestrator/run-3qj038s6`):** the delivery blockers described in this guide are fixed — `npm test` 718/718, `npx tsc --noEmit` 0 errors, `npm run build` runs the PWA step and `next build`, and a smoke run returns 200 for `/en`, `/fa`, `/en/countries`, `/fa/categories`, `/en/search`, `/en/recipes/ghormeh-sabzi`, `/robots.txt`, `/sitemap.xml` with `<html lang="fa" dir="rtl">`. Where a section below still calls a P0 gap open, read it as the finding that has since been closed; the full list and the remaining gaps are in `00-qa-code-review.md` → *Resolution status*.


This guide deploys Cookella on a Linux server managed by **aaPanel** with **Nginx**: Node.js 24, the app code under `/www/wwwroot/cookella`, a persistent data directory under `/www/data/cookella`, a Supervisor/daemon process bound to `127.0.0.1:3000`, an Nginx reverse proxy on ports 80/443 with Let's Encrypt, and a cron job that takes SQLite backups.

Cookella has no external database and no API keys. What it does need is a **Node.js ≥ 24** runtime and a **persistent disk** for the SQLite database, uploads and backups.

> **Read section 1 first.** This delivery is not deployable as-is: the Next.js build is currently broken. Everything below the gap section assumes you have applied the listed fixes. If you skip them, the app exits immediately and you will be debugging the code, not the panel.

---

## 1. Before you deploy — known gaps (blocking)

These are verified against the current PR branch, not guesses. Fix them in the repository (or in a follow-up PR) before putting this on the internet.

| Area | Verified state | What has to happen |
| --- | --- | --- |
| Next.js build | `npx next build` fails: **"doesn't have a root layout"** — `src/app/layout.tsx` does not exist | Add a root layout that renders `<html lang>`/`<body>` (and the `dir="rtl"` handling for `fa`). |
| Client components | *(Re-verified — no action)* `'use client'` is already the first line of `AuthForm`, `CookingMode` and `IngredientList`; the other components use no hooks. | Keep the directive on any component that uses hooks or browser APIs. |
| TypeScript | `npx tsc --noEmit` reports **270 errors** | Fix the type errors; do not deploy with `ignoreBuildErrors`. |
| Build script | `npm run build` and `npm run pwa:build` only generate PWA assets into `public/` — they **do not build Next.js** | After adding a real `next build` (e.g. a `build:next` script or fixed `build`), run both: PWA assets then the Next build. |
| Start script | `npm start` runs `src/index.ts`, which is the scaffold stub that prints a greeting | Point the production start at `next start` (see section 11). |
| Config | There is no `next.config.*` in the repo | Create one if the deployment needs headers, image domains or `output: "standalone"`. |
| Test assets | One test fails because `public/icons/icon-192.png` is not committed in the PR | Commit the icon (or generate it in CI with the PWA build) so `npm test` is green. |
| Repository hygiene | **194 `.npm/_cacache` files** are committed | Remove the committed npm cache from Git; keep it only as an optional offline install aid on disk. |
| Health endpoint | No `/api/health` route exists | Add one, or use `/en` as the reachability probe (section 15). |

**Do not** paste this guide's commands until those items are resolved. Everything after this section describes the intended production setup and works once the code builds.

Also be aware of the current security posture: the seed creates **demo accounts with published passwords** (`admin@cookella.example` / `CookellaAdmin!2026`, etc.). Change or delete them before the site is publicly reachable.

---

## 2. Target architecture

```
Internet → :80 / :443 (Nginx, aaPanel site, Let's Encrypt)
              │  reverse proxy
              ▼
      127.0.0.1:3000 (Node 24, Next.js)
              │
              ├── /www/data/cookella/cookella.db      SQLite (COOKELLA_DB)
              ├── /www/data/cookella/uploads          user uploads (symlinked)
              └── /www/data/cookella/backups          timestamped snapshots
```

- **Only 80 and 443 are public.** Port 3000 binds to loopback and is never opened in the firewall.
- **The code directory can be replaced; the data directory must not be.** That is why the database lives outside `/www/wwwroot/cookella`.
- Node is installed and selected through aaPanel's Node.js version manager so the panel's project tooling can see it.

---

## 3. Prerequisites

- A Linux server (Ubuntu/Debian or CentOS/Alma/Rocky) with aaPanel installed, root or panel-admin access.
- A domain name with an A/AAAA record pointing at the server (needed for Let's Encrypt).
- **Node.js ≥ 24.** Node 20 is unsupported (it has no `node:sqlite`). Node 22.13+ and 23.4+ work without flags; the launcher `scripts/node-run.mjs` adds `--experimental-sqlite` only for 22.5–22.12 / 23.0–23.3. Use 24 and this never matters.
- Roughly 1 GB RAM free (the Next build is the memory peak), 1–2 GB disk for code and `node_modules`, plus room for data that grows over time.
- Outbound HTTPS for `npm ci`, or the repository's committed `.npm/` cache for an offline install.
- Optional but recommended: your cloud provider's firewall/security group configured alongside aaPanel's (both must allow 80/443).

Menu names in aaPanel change between 8.x releases. Names below follow the current 8.x English UI; if yours differs slightly (e.g. **Website → Node Project** instead of **Project → Node project**), treat it as approximate and look for the equivalent entry.

---

## 4. Install Node.js 24

1. Open aaPanel → **App Store**.
2. Find and open **Node.js version manager** (also labelled Node.js Manager in some builds) and install it if it is not installed.
3. In the version manager, install **v24.x** (the latest 24.x it offers). aaPanel places it under `/www/server/nodejs/<version>/`.
4. Confirm the binary and version:

```bash
/www/server/nodejs/v24.0.0/bin/node -v
```

If the version manager does not list a 24.x release yet (its catalogue lags upstream), install Node 24 with `nvm` in the Terminal and note the absolute path:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.nvm/nvm.sh
nvm install 24
which node     # e.g. /root/.nvm/versions/node/v24.x.y/bin/node
```

Either way, **record the absolute `node` path** — you will use it as the interpreter in the Supervisor configuration (section 11). Always verify with the actual binary rather than trusting `node -v`, because aaPanel's panel shell and the site user may see different `PATH`s.

---

## 5. Create the site

1. aaPanel → **Website** → **Add site** (in the newer UI: **Website** → **Add site**; some builds expose the same dialog under **Website → PHP Project** with a static option).
2. **Domain**: `cookella.example.com` (your domain).
3. **PHP version**: choose the **static / pure-static** option (labels vary: "Static", "Pure static", "No PHP"). Cookella is a Node app; it must **not** be served by PHP-FPM.
4. Do **not** create a database and do **not** create FTP from this dialog.
5. Submit. aaPanel creates the docroot, typically `/www/wwwroot/cookella.example.com`. You will not put code there — Cookella runs from `/www/wwwroot/cookella`.

Keeping the code in `/www/wwwroot/cookella` (not in the docroot) is intentional: the site's docroot will be unused, and all traffic is proxied. Never serve the project directory directly as a static site — that would expose `data/`, `.env` and source files.

If your aaPanel only offers PHP sites here, create the site anyway with a static/PHP placeholder, then use section 13 to replace the generated `location /` block with the reverse proxy. The PHP setting is irrelevant once every request is proxied.

---

## 6. Put the code on the server

Preferred: clone into `/www/wwwroot/cookella`.

```bash
mkdir -p /www/wwwroot
cd /www/wwwroot
git clone --depth 1 -b <branch> https://github.com/ehssanehs/cookella.git cookella
cd cookella
git rev-parse --short HEAD   # record the deployed commit
```

If the branch or repository is private, clone from a machine with credentials and upload, or use **Files** in aaPanel to upload an archive and extract it. Keep the commit hash in your notes — it is the only reliable answer to "what is actually deployed".

Notes:

- Avoid storing credentials in the URL (`https://user:token@...`) in shell history. Use a deploy key or the panel only to transport an archive.
- The PR currently commits the npm cache (`.npm/`); exclude it on upload if you are not cloning:

```bash
rsync -av --exclude node_modules --exclude .npm --exclude .git --exclude 'data/*.db*' \
  ./cookella/ /www/wwwroot/cookella/
```

- `data/` is git-ignored, so a `git pull` will not delete it — but a fresh clone or a re-upload will. This is exactly why the database and uploads live in `/www/data/cookella` (section 7).

---

## 7. Install dependencies with `npm ci`

Open aaPanel → **Terminal** (or SSH), then:

```bash
cd /www/wwwroot/cookella
export PATH=/www/server/nodejs/v24.0.0/bin:$PATH   # or the path you recorded in section 4
node -v
npm -v
npm ci
```

- Replace the `PATH` export with your real Node 24 path.
- `npm ci` requires `package-lock.json` (present) and refuses to run if it is out of sync with `package.json` — that is the point: it produces a reproducible tree.
- Do **not** use `--omit=dev`: the production build needs `typescript` and the Next toolchain, which are devDependencies here.
- Offline installation: the repository ships a pre-populated cache, so `npm ci --offline --cache /www/wwwroot/cookella/.npm` works on a server with no registry access. Apply the same `--offline --cache` flags to later `npm run build` only where it shells out to npm; plain scripts do not need them.
- Run the install as root (or the panel user), then fix ownership once (section 8). Do not leave a root-owned `node_modules` behind if the app runs as `www`.

Verify the runtime can open SQLite before going further:

```bash
node scripts/node-run.mjs -e "require('node:sqlite')"
# expects: node:sqlite import OK (Node v24.x.y)
```

If this fails, you are on the wrong Node version — fix that now, not after the first restart loop.

---

## 8. Environment variables

Cookella reads **one** environment variable for storage: `COOKELLA_DB`. There is no `.env.example` in the repository and no required secrets.

| Variable | Value | Why |
| --- | --- | --- |
| `COOKELLA_DB` | `/www/data/cookella/cookella.db` | Keeps the SQLite file outside the code directory so a redeploy cannot delete it. |
| `NODE_ENV` | `production` | Standard Next.js production mode. |
| `PORT` | `3000` | Optional; the port is also passed on the command line, which is explicit and preferred. |

Important limitation in this delivery: the **uploads root is not configurable by an environment variable**. The code resolves it as `<project root>/data/uploads`. To keep uploads outside the code directory as well, make it a **symlink** (section 9). Also note that the backup directory defaults to `<project root>/data/backups` and is configurable only with the `--dir` flag, not with an environment variable.

Where to set `COOKELLA_DB`:

- **aaPanel → Project → Node project** (or **Website → Node Project**): the project form has an environment-variables field (`KEY=VALUE` lines). This is the cleanest place because the panel injects it into the running process.
- If you run the process from **Supervisor**, put it in the Supervisor program configuration's `environment=` line (section 11).
- Do **not** create a `.env` and assume it is loaded: the Next.js runtime loads `.env` files, but your `db:migrate`/`seed`/`backup` shell commands do not, so the two paths can silently target different databases. Use the shell export plus the panel variable, and pass `--db` explicitly in cron.

Safest verification — run every admin command with an explicit `--db`, so nothing depends on where the variable was set:

```bash
cd /www/wwwroot/cookella
export COOKELLA_DB=/www/data/cookella/cookella.db
npm run db:migrate -- --db "$COOKELLA_DB"
```

---

## 9. Create the persistent data directories

Decide on a single owner for the runtime — aaPanel's usual site user is **`www`**. Create the data tree and give it to that user:

```bash
mkdir -p /www/data/cookella/uploads /www/data/cookella/backups
chown -R www:www /www/data/cookella
chmod 750 /www/data/cookella /www/data/cookella/uploads /www/data/cookella/backups
```

Then link the fixed uploads path to it, so uploads survive a code refresh:

```bash
mkdir -p /www/wwwroot/cookella/data
rmdir /www/wwwroot/cookella/data/uploads 2>/dev/null || true
ln -s /www/data/cookella/uploads /www/wwwroot/cookella/data/uploads
chown -h www:www /www/wwwroot/cookella/data/uploads
```

Verify the link resolves and is writable by the runtime user:

```bash
ls -l /www/wwwroot/cookella/data/uploads
sudo -u www test -w /www/wwwroot/cookella/data/uploads && echo "uploads writable by www"
```

And make sure the code tree itself is readable by `www`, with the generated artifacts writable where needed:

```bash
chown -R www:www /www/wwwroot/cookella
```

Consider `chmod 640` on the database once it exists, and `700` on `backups` — backup files contain user data.

Why the database path matters: with the default `./data/cookella.db`, the database sits inside the project. A redeploy that replaces the directory removes the database and every user account with it. Setting `COOKELLA_DB=/www/data/cookella/cookella.db` removes that failure mode; only the uploads symlink above keeps images safe as well.

---

## 10. Migrate and seed

Migrations are ordered, transactional and idempotent; seeding upserts the bilingual sample catalogue and also applies pending migrations. Run both as the runtime user so file ownership is right:

```bash
cd /www/wwwroot/cookella
sudo -u www env COOKELLA_DB=/www/data/cookella/cookella.db \
  npm run db:migrate -- --db /www/data/cookella/cookella.db

sudo -u www env COOKELLA_DB=/www/data/cookella/cookella.db \
  npm run seed -- --db /www/data/cookella/cookella.db
```

- `--dry-run` reports counts without writing — use it for a first look:

```bash
sudo -u www env COOKELLA_DB=/www/data/cookella/cookella.db npm run seed -- --dry-run --db /www/data/cookella/cookella.db
```

- Do **not** seed with the real user base present: the seed creates demo accounts with published passwords. If you are seeding a production database, change those passwords or delete the accounts immediately (and check the admin login at `/en/login`).
- Confirmation:

```bash
ls -l /www/data/cookella/cookella.db
```

You should also see `-wal` and `-shm` sidecars while the app is running (WAL mode); they are normal and disappear on a clean shutdown. Backups use `VACUUM INTO`, so they never need the sidecars.

---

## 11. Build and start the process

### 11.1 Build order

Current scripts: `npm run build` (= `npm run pwa:build`) only writes PWA artifacts into `public/`. It does **not** build the Next.js app. After applying the fixes in section 1, the production sequence is:

```bash
cd /www/wwwroot/cookella
export PATH=/www/server/nodejs/v24.0.0/bin:$PATH
npm run pwa:build        # generates public/ manifests, icons, service worker
npx next build           # the real Next.js production build (once the layout and type fixes land)
```

If `npx next build` prints "doesn't have a root layout", the fix from section 1 has not been applied — stop here.

Budget memory for the build on a small VPS; if it is killed, build with a temporary swap file or build elsewhere and copy `.next/`.

### 11.2 Startup command

Once the start script points at Next, either form works:

```bash
npm run start -- -p 127.0.0.1:3000
```

or, explicitly and independently of `package.json`:

```bash
npx next start -p 127.0.0.1:3000
```

Binding to `127.0.0.1` is what keeps the Node process off the public interface. Do not bind `0.0.0.0` and then rely on a firewall rule alone.

### 11.3 Run it under Supervisor/daemon

aaPanel has two overlapping ways to keep a Node process alive. Pick **one** — normally the panel's Node project feature — and do not run the same app under both (two listeners on port 3000 means whichever starts second dies and the panel will report a false failure).

**Option A — Project → Node project (preferred for aaPanel)**

1. aaPanel → **Project** (newer builds: **Website → Node Project**).
2. Add a project: name `cookella`, project path `/www/wwwroot/cookella`, run user `www`, Node version **24.x**, startup command `npx next start -p 127.0.0.1:3000` (or `npm run start -- -p 127.0.0.1:3000`), port `3000`, environment variable `COOKELLA_DB=/www/data/cookella/cookella.db`.
3. Enable the **auto-start / daemon** switch and save, then **Start** it.
4. Confirm: `ss -ltnp | grep 3000` must show a `LISTEN` on `127.0.0.1:3000` owned by the Node process.

Some aaPanel versions auto-generate a reverse proxy for a Node project. Check it afterwards (section 12) — the generated block usually lacks `client_max_body_size 6m`, so uploads over the default limit would fail with 413.

**Option B — Supervisor (when the panel's Node project form is unavailable or you need restart policies)**

1. aaPanel → **App Store** → install **Supervisor Manager** (labelled Supervisor in some builds) if missing.
2. Add a program:

```ini
[program:cookella]
directory=/www/wwwroot/cookella
command=/www/server/nodejs/v24.0.0/bin/node /www/wwwroot/cookella/node_modules/next/dist/bin/next start -p 127.0.0.1:3000
user=www
autostart=true
autorestart=true
startsecs=5
startretries=3
stopasgroup=true
killasgroup=true
stdout_logfile=/www/data/cookella/logs/cookella.out.log
stderr_logfile=/www/data/cookella/logs/cookella.err.log
environment=COOKELLA_DB="/www/data/cookella/cookella.db",NODE_ENV="production",PATH="/www/server/nodejs/v24.0.0/bin:/usr/local/bin:/usr/bin:/bin"
```

Note the absolute `node` path and the `PATH` in `environment=`. Supervisor does not read your shell profile; with no `PATH`, `npm` and `node` are "command not found" and the program exits in a restart loop.

3. Create the log directory first, owned by `www`:

```bash
mkdir -p /www/data/cookella/logs && chown -R www:www /www/data/cookella/logs
```

4. Save, then start and enable autostart. A clean `supervisorctl status`/panel status is `RUNNING`, not `BACKOFF` or `FATAL`.

If the process starts and exits within a second, the cause is almost always the build (section 1) or the `PATH`/interpreter — check the log file before touching anything else.

---

## 12. Reverse proxy configuration

1. aaPanel → **Website** → click the domain → **Config** (the site configuration / config file view).
2. Open the configuration file. aaPanel stores it at `/www/server/panel/vhost/nginx/<domain>.conf`; the panel's editor edits that file.
3. Replace the generated `location /` block (or the auto-generated Node project proxy) with the following, keeping the existing `server_name`, `listen` and SSL directives aaPanel manages:

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name cookella.example.com;

    # 5 MB upload limit in the app; allow a little overhead for multipart framing.
    client_max_body_size 6m;

    # Do not log every Next static asset twice.
    location /_next/static/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        access_log off;
        expires 30d;
        add_header Cache-Control "public, immutable";
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_redirect off;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        proxy_connect_timeout 10s;
        proxy_send_timeout 60s;
        proxy_read_timeout 60s;
        proxy_buffering off;
    }
}
```

4. Save and reload Nginx. In the panel use **Reload** (or in a terminal `nginx -t && nginx -s reload`); confirm the syntax test passes **before** reloading so you do not take the site down.

Notes:

- **`client_max_body_size 6m`** belongs at the `server` block level, not only inside the location, so the 413 behaviour is predictable. Cookella caps uploads at 5 MB in code (`MAX_UPLOAD_BYTES = 5 * 1024 * 1024`); 6 MB leaves room for the multipart envelope. If you also use aaPanel's "Project → Node project" auto-proxy, check that this directive exists in *that* server block — the auto-generated one often sets nothing and default (1 MB) applies, which shows up as a 413 on image upload.
- Do not add a separate static-file server for the project directory. Only `/_next/static/` is optionally bypassed above; by default proxying everything is fine and avoids cache mismatch during deploys.
- The `Upgrade`/`Connection` headers are harmless and let you attach a debugger or use HMR if you ever run `next dev` behind it. Remove them for a pure production setup if you prefer.
- `proxy_buffering off` keeps large uploads and DASH/SQLite streaming responses predictable; it costs a little throughput at very high traffic, which is not Cookella's case.
- After reload: `curl -I http://127.0.0.1:3000/` (direct) and `curl -I https://cookella.example.com/` (through Nginx) should both respond. Direct fail + proxied fail means the process is down. Direct OK + proxied 502 means the proxy points at the wrong port.

---

## 13. SSL with Let's Encrypt

1. aaPanel → **Website** → click the domain → **SSL**.
2. Select **Let's Encrypt**, choose the domain, and apply. The domain must already resolve to this server and port 80 must be reachable from the public internet for the HTTP-01 challenge (no password-protected site, no proxy in front during issuance).
3. After issuance, enable **Force HTTPS** so port-80 requests redirect to 443.
4. Optionally add HSTS (`max-age=31536000; includeSubDomains`) once you are sure the certificate renews. aaPanel installs a renewal cron for Let's Encrypt automatically — verify it exists in **Cron**; without renewal the site starts serving certificate warnings after ~90 days.

The session cookie is issued over the proxied connection; since you set `X-Forwarded-Proto`, the app can mark it `Secure` when it does so. Nothing in the panel's SSL step changes application behaviour.

---

## 14. Firewall and port exposure

Public surface should be **80 and 443 only**.

1. aaPanel → **Security** → **Firewall**: ensure 80 and 443 are allowed, and that 3000 is **not** in the allow list. Also publish aaPanel's own admin port only to your IPs if you can.
2. Cloud provider security group (AWS/Aliyun/Hetzner/…): the same rule. aaPanel's firewall and the provider's group are independent; a port closed in one and open in the other is still exposed.
3. Confirm the process is loopback-only:

```bash
ss -ltnp | grep ':3000'
# want: LISTEN 0 ... 127.0.0.1:3000
```

If it shows `0.0.0.0:3000` or `[::]:3000`, the startup command is wrong — go back to section 11.2 and bind `127.0.0.1:3000`. The Nginx proxy does not need the app to listen on the public interface.

4. From outside the server, verify port 3000 is unreachable: `curl --max-time 5 http://<server-ip>:3000/` should time out or be refused, never return an HTML page.

---

## 15. Logs

| What | Where |
| --- | --- |
| App stdout (Supervisor) | `/www/data/cookella/logs/cookella.out.log` |
| App stderr (Supervisor) | `/www/data/cookella/logs/cookella.err.log` |
| Node-project logs | shown in the Project → Node project panel, and written where the panel stores project logs (path shown per project) |
| Nginx access | `/www/wwwlogs/<domain>.log` |
| Nginx error | `/www/wwwlogs/<domain>.error.log` |
| Panel operations | aaPanel → **Logs** (panel log) |

Useful checks:

```bash
tail -n 100 /www/data/cookella/logs/cookella.err.log
tail -f /www/wwwlogs/cookella.example.log
nginx -t && nginx -s reload
```

There is **no `/api/health` endpoint** in this delivery. For a reachability probe use `/en` (or `/fa`):

```bash
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/en
```

A readiness endpoint would be a good addition; until then, monitoring on `/en` plus a log check is the honest baseline. Log files grow without limit — enable aaPanel's log-cut task (or `logrotate`) for `/www/wwwlogs/*` and a size-based rotation for the Supervisor logs.

---

## 16. Backups with Cron

`npm run backup` takes a timestamped, integrity-checked snapshot using `VACUUM INTO`, so no `-wal`/`-shm` sidecars are needed. It writes to `data/backups/` by default; pass `--dir` to put it on the persistent volume, and `--db` so the target is unambiguous.

1. aaPanel → **Cron** → **Add task** → type **Shell script**, hourly/daily as you prefer (daily is typical for a small site; run it at a quiet hour).
2. Script (this is the whole retention + rotation policy in one command):

```bash
set -e
cd /www/wwwroot/cookella
export PATH=/www/server/nodejs/v24.0.0/bin:$PATH
export COOKELLA_DB=/www/data/cookella/cookella.db

# 1) snapshot (integrity-checked by the script)
sudo -u www env COOKELLA_DB="$COOKELLA_DB" \
  npm run backup -- --db "$COOKELLA_DB" --dir /www/data/cookella/backups

# 2) retention: keep 14 days of snapshots
find /www/data/cookella/backups -maxdepth 1 -name 'cookella-*.db' -mtime +14 -delete

# 3) optional: copy the newest snapshot off-server
# rsync -az --remove-source-files --include='cookella-*.db' --exclude='*' \
#   /www/data/cookella/backups/ backup@backup-host:/srv/cookella/
```

3. Also back up **uploads** (images are user data) and keep a copy of the deployed commit hash. A database-only backup cannot restore a site whose images are gone:

```bash
tar czf /www/data/cookella/backups/uploads-$(date +%Y%m%d).tar.gz -C /www/data/cookella uploads
find /www/data/cookella/backups -name 'uploads-*.tar.gz' -mtime +14 -delete
```

4. Verify the backup job actually ran at least once (task log in **Cron**, and `ls -lh /www/data/cookella/backups`). A cron entry that has never produced a file is not a backup.
5. Off-server copies: an on-disk snapshot on the same server protects against a bad deploy, not against losing the server. Ship them to object storage or another host. If you use cellphone-number/`rsync`, prefer a dedicated user with a key, not root.

Note on `--db` and the app: backing up a live WAL database with `VACUUM INTO` is safe while the app runs; the script does not need the process stopped. Restoring does.

---

## 17. Restore procedure

`npm run restore` verifies the snapshot with `PRAGMA integrity_check`, stages a copy beside the live database and atomically renames it into place. Usage:

```bash
npm run restore -- data/backups/cookella-<timestamp>.db [--db /path/to/cookella.db]
```

Sequence in production:

1. **Stop the process** first — in Project → Node project, or Supervisor (`stop`). Restoring under a running app can leave the app holding the old inode.
2. Stop any cron job that runs `backup` (or accept one racing snapshot).
3. Take a fresh snapshot of the *current* (possibly broken) database, so the restore is itself reversible.
4. Run the restore as the runtime user, with explicit paths:

```bash
cd /www/wwwroot/cookella
sudo -u www env COOKELLA_DB=/www/data/cookella/cookella.db \
  npm run restore -- /www/data/cookella/backups/cookella-20261230-031500.db \
  --db /www/data/cookella/cookella.db
```

5. Check ownership of the restored file (`chown www:www` if the command ran as root).
6. Start the process and probe `/en`. If the app starts but serves stale data, confirm `COOKELLA_DB` still points at the restored path and that no `.db-wal` from the old file was restored alongside it — `VACUUM INTO` snapshots are single-file, so sidecars from the live database should be removed or rotated out by the restore.

Never restore `uploads/` from a database backup; it is a separate tar you took in section 16. Extract it to `/www/data/cookella/` with `--strip-components` care so it does not create `uploads/uploads`.

---

## 18. Disk usage monitoring

The things that grow: SQLite file, uploads, backups, logs, `node_modules`, the Next `.next/` build, and (if committed/present) the npm cache.

```bash
df -h /                      # overall
du -sh /www/data/cookella/*  # data breakdown
du -sh /www/wwwroot/cookella/node_modules /www/wwwroot/cookella/.next
ls -lah /www/data/cookella/backups | tail
```

- Enable aaPanel's disk/CPU monitoring (the panel's monitor widget) so you get a warning before the disk is full. A full disk makes SQLite writes fail and the app return 500s.
- Retention in section 16 bounds backups. If you measure `uploads/` growing regardless, that is expected for a user-content site; set a quota policy in the product rather than deleting files manually.
- `VACUUM INTO` snapshots are roughly the size of the database; 14 daily copies of a 200 MB database is 2.8 GB. Size retention against your disk.
- If the committed `.npm/_cacache` is still in the repo, delete it from the working tree after install (`rm -rf .npm`) — it is only useful for offline installs and it is large.

---

## 19. Updating (redeploy) checklist

1. Note the current commit and take a backup (or wait for the daily one, but do it manually before a schema migration).
2. Stop the process.
3. `git pull` (or re-upload) into `/www/wwwroot/cookella`. The data directory is untouched because it is outside the tree and `data/` is git-ignored.
4. `npm ci` — never `npm install` in production: `ci` is reproducible and refuses a stale lockfile.
5. `npm run db:migrate -- --db /www/data/cookella/cookella.db` (migrations are idempotent).
6. `npm run pwa:build` then `npx next build`.
7. Start the process, probe `/en`, check the error log.
8. If the deploy fails, roll back the commit and — only if the migration was destructive — restore the pre-deploy snapshot with the stop-restore-start sequence in section 17.

Do **not** skip step 6 because "nothing in the code changed": a stale `.next/` against new `node_modules` is a classic source of 500s after a dependency bump.

---

## 20. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Service enters a restart loop / exits within a second | The app never builds: missing root layout, 270 TypeScript errors — see section 1. Or `npm run start` still points at the `src/index.ts` greeting stub. | Apply the section 1 fixes; set the startup command to `npx next start -p 127.0.0.1:3000`; check stderr log for the actual error. |
| `Cannot find module 'node:sqlite'` / `ERR_UNKNOWN_BUILTIN_MODULE` | Wrong Node version. Node 20 has no `node:sqlite`; 22.5–22.12 and 23.0–23.3 need `--experimental-sqlite`; the launcher only adds it when it detects those versions. | Select Node 24 in the Node.js version manager and, for Supervisor, use the absolute `/www/server/nodejs/v<24>/bin/node` path in `command`. Re-run the `node:sqlite` probe from section 7. |
| `EACCES: permission denied` on the database, `uploads/` or `backups/` | Directories created as root, or the process runs as `www` against a root-owned `/www/data/cookella`, or the uploads symlink points at a root-owned target. | `chown -R www:www /www/data/cookella`; `chown -h www:www /www/wwwroot/cookella/data/uploads`; `sudo -u www test -w ...` for each path. |
| **502 Bad Gateway** from Nginx | Port/process mismatch: the app is down, bound to a different port, or bound to `::1` only while the proxy points at `127.0.0.1`. | `ss -ltnp \| grep 3000`; `curl -I http://127.0.0.1:3000/`; align `proxy_pass` and the startup `-p` value; check the app log for a crash. |
| **413 Request Entity Too Large** on image upload | Nginx default body limit (1 MB) on the server block — often the auto-generated Node-project proxy, not the block you edited. | Put `client_max_body_size 6m;` at the `server` level; `nginx -t && nginx -s reload`; confirm you edited the file in the vhost directory for this domain. |
| Node project shows "not running" after a server reboot | Autostart not enabled, or Supervisor autostart off, or systemd unit (if you bypassed the panel) not enabled. | Enable autostart in Project → Node project / Supervisor; reboot once to verify; for Supervisor check `autostart=true`. |
| 500 on every page after a successful start | Missing `COOKELLA_DB` for the process (database created under a different path), unapplied migrations, or a bad `.next/` build. | Compare `ss -ltnp` environment, run `npm run db:migrate -- --db ...` with the same path, rebuild. |
| `npm ci` fails with lockfile mismatch | `package.json` and `package-lock.json` are out of sync in the branch. | Fix the lockfile in the repo (a deploy is not the place to regenerate it), or use `npm install` locally to produce the lock and commit it. |
| Build killed (OOM) | Small VPS and the Next build peak. | Add swap temporarily, close other sites, or build on another machine and copy `.next/` plus `node_modules`. |
| Permission denied reading the site config | Editing files as a non-root panel user. | Use the panel's editor or root. |
| Cannot reach the site but the panel is fine | Cloud security group closed 80/443, or DNS not pointing at the server yet, or the firewall entry was added to the wrong rule set. | Check both firewall layers; `curl -I http://127.0.0.1:3000/` from the server proves the app side. |

---

## 21. aaPanel vs plain Linux + systemd

| Concern | aaPanel (this guide) | Plain Linux + systemd |
| --- | --- | --- |
| Node version | App Store version manager; the panel injects `PATH` for projects | You install Node 24 (NodeSource, tarball, or nvm) and pin it in the unit |
| Process supervision | Project → Node project, or Supervisor Manager; autostart is a checkbox | A `.service` unit with `Restart=always`, enabled with `systemctl enable --now` |
| Reverse proxy | Site config edited in the panel, Nginx vhost auto-managed | You write the Nginx `server` block and run `nginx -t`/`reload` |
| TLS | SSL → Let's Encrypt button, plus an automatic renewal cron | `certbot --nginx` and its systemd timer |
| Backups | Cron menu with a shell task | A systemd timer or `crontab -e` |
| Debugging | Panel log viewers, plus the same files on disk | `journalctl -u cookella`, the same log files |
| Failure modes | Panel-managed state can drift from disk (auto-proxy missing `client_max_body_size`, wrong Node selected for the project, two supervisors for one app) | One explicit unit and one explicit vhost: fewer invisible defaults |
| Cost | Panel is one more service to keep patched | Fewer moving parts, more files to maintain yourself |

Choose aaPanel when the same server also hosts PHP sites/websites/Let's Encrypt that you want to click through. Choose systemd when the team is comfortable with units and wants the whole runtime in version control. Either way the application-specific parts of this guide are identical: Node ≥ 24, `COOKELLA_DB` outside the code tree, loopback-only port 3000, a 6 MB Nginx body limit, a Supervisor/unit with an absolute interpreter path, and backups that are moved off the server.

---

## Appendix — where things live

| Path | Contents |
| --- | --- |
| `/www/wwwroot/cookella` | Checked-out code, `node_modules`, `.next` |
| `/www/data/cookella/cookella.db` | SQLite database (`COOKELLA_DB`) |
| `/www/data/cookella/uploads` | User uploads (symlinked from `<project>/data/uploads`) |
| `/www/data/cookella/backups` | `cookella-<timestamp>.db` snapshots, uploads tarballs |
| `/www/data/cookella/logs` | Supervisor stdout/stderr |
| `/www/server/panel/vhost/nginx/<domain>.conf` | Nginx vhost aaPanel manages |
| `/www/wwwlogs/<domain>.log` | Nginx access/error logs |
| `/www/server/nodejs/<version>/bin/node` | Node 24 binary selected in the version manager |

Related docs: `01`–`03` in this folder cover the product, local setup and testing. This document only covers the aaPanel deployment and assumes those fixes have landed.
