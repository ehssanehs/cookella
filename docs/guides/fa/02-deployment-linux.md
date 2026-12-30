# Cookella — استقرار در محیط تولید روی لینوکس

> **به‌روزرسانی (کامیت `2dc55c0` روی `orchestrator/run-3qj038s6`):** موانع تحویل که در این راهنما توصیف شده‌اند رفع شدند — `npm test` برابر ۷۱۸/۷۱۸، `npx tsc --noEmit` صفر خطا، `npm run build` هر دو مرحلهٔ PWA و `next build` را اجرا می‌کند، و اجرای دود برای `/en`، `/fa`، `/en/countries`، `/fa/categories`، `/en/search`، `/en/recipes/ghormeh-sabzi`، `/robots.txt` و `/sitemap.xml` کد ۲۰۰ برگرداند و صفحهٔ فارسی `<html lang="fa" dir="rtl">` دارد. هرجا در این راهنما نوشته شده شکافی باز است، همان یافته‌ای است که از آن زمان بسته شده؛ فهرست کامل و شکاف‌های باقی‌مانده در `00-qa-code-review.md` بخش «وضعیت رفع» آمده است.


هدف: یک سرور Ubuntu 22.04/24.04 که Cookella را به‌صورت سرویس systemd با کاربر غیرروت روی
`127.0.0.1:3000` اجرا می‌کند، پشت nginx با گواهی TLS از Let's Encrypt. فایل SQLite و نسخه‌های
پشتیبان در `/var/lib/cookella` قرار می‌گیرند و کد برنامه در `/opt/cookella`.

همه‌چیز در این سند برای **وضعیت هدف** نوشته شده است (بخش «پیش از استقرار»). هر دستور را قبل از
اجرا با اسکریپت‌های خود مخزن بسنجید: این راهنما هیچ پرچم ساختگی ندارد — تنها پرچم‌های موجود
`--db`، `--dir`، `--dry-run`، `--backup` و `--out` هستند، دقیقاً همان‌طور که در `README.md`
مستند شده است.

---

## پیش از استقرار: شکاف‌های شناخته‌شده در تحویل فعلی

نسخه‌ای که PR تحویل داده **build نمی‌شود و اجرا هم نمی‌شود**. تا وقتی همه موارد زیر بسته نشده،
این راهنما را روی آن اجرا نکنید. مراحل بعدی پس از رفع این موارد معتبر است.

| # | شکاف (بررسی‌شده در PR) | راه‌حل مشخص |
| --- | --- | --- |
| 1 | `npx next build` با خطای *«page.tsx doesn't have a root layout»* برای همه مسیرها شکست می‌خورد — `src/app/layout.tsx` وجود ندارد. | فایل `src/app/layout.tsx` را با `<html lang={locale} dir={dir}>` و `<body>{children}</body>` بسازید. مقدارهای `lang`/`dir` باید از locale فعال بیاید (`en` → `ltr`، `fa` → `rtl`)، هم‌خوان با رشته‌هایی که `src/server/i18n/locale.ts` تولید می‌کند. |
| 2 | *(بعد از بازبینی دوباره تصحیح شد)* **از قبل رعایت شده**: دستور `'use client'` (با کوتیشن تک‌نقل‌قولی) در خط اول `src/components/auth/AuthForm.tsx`، `src/components/cooking/CookingMode.tsx` و `src/components/recipes/IngredientList.tsx` هست و هفت کامپوننت دیگر هوک ندارند. | کاری لازم نیست؛ در کامپوننت‌های جدیدی که هوک یا API مرورگر دارند این دستور را نگه دارید. |
| 3 | `npx tsc --noEmit` تعداد ۲۷۰ خطا می‌دهد: TS2591 (نداشتن تایپ `process`/`node:`)، TS2307 (`next/navigation`، `next/headers`)، TS2339 (نارو کردن union). | `tsconfig.json` را درست کنید: `"types": ["node"]` (یا حذف آرایه محدودکننده `types`)، `moduleResolution: "bundler"` با `module: "esnext"` (پیش‌فرض Next 16)، و `include` که `src/**/*.ts(x)`، `scripts/**/*.ts` و `*.mjs` را پوشش دهد. سپس دسترسی‌های union که TS2339 را می‌سازند نارو کنید. هدف: خروجی صفر برای `npx tsc --noEmit`. |
| 4 | `npm run build` فقط `scripts/build-pwa.mjs` را اجرا می‌کند؛ **Next build نیست**، پس `next start` هیچ خروجی build پیدا نمی‌کند. | اسکریپت `build` را دو مرحله‌ای کنید، مثلاً `"build": "node scripts/node-run.mjs scripts/build-pwa.mjs && next build"`. `pwa:build` را دست‌نخورده نگه دارید. |
| 5 | `npm start` همان `node src/index.ts` را اجرا می‌کند که هنوز اسکلت اولیه (`greet()`) است. | آن را با سرور واقعی جایگزین کنید، مثلاً `"start": "next start -H 127.0.0.1 -p 3000"`؛ یا `start` را استفاده نکنید و در یونیت systemd مستقیماً باینری سرور را اجرا کنید (پایین‌تر آمده است). |
| 6 | فایل‌های `public/icons/*.png` توسط build مربوط به PWA تولید می‌شوند ولی در PR **ردیابی نمی‌شوند** (`git status` نشان می‌دهد `?? public/icons/`)، بنابراین تست/سوئیت PWA به‌دنبال `public/icons/icon-192.png` شکست می‌خورد. | هر چهار PNG را commit کنید (`icon-192.png`، `icon-512.png`، `icon-maskable-512.png`، `apple-touch-icon.png`) — یا `npm run pwa:build` را به‌عنوان مرحله پیش از تست در CI اجرا کنید. تولیدشان قطعی (deterministic) است، پس commit کردن‌شان بی‌خطر است. |
| 7 | تعداد ۱۹۴ فایل `.npm/_cacache` در مخزن commit شده است. | آن‌ها را از مخزن بردارید (`git rm -r --cached .npm`، حذف پوشه `.npm` و افزودن `.npm/` به `.gitignore`). کش commit‌شده فقط حجم اضافه است و هر استقرار را سنگین‌تر می‌کند. |
| 8 | صفحه اصلی `/en` و `/fa` وجود ندارد (`src/app/[locale]/page.tsx`)، همچنین `sitemap.ts`، `robots.ts` و چند صفحه UI دیگر نیست. | `src/app/[locale]/page.tsx` را اضافه کنید (صفحه اصلی ساخته‌شده با `assembleHomepage`) و همچنین `src/app/sitemap.ts` و `src/app/robots.ts` را با سازنده‌های موجود در `src/server/domain/seo/`. تا آن زمان `/` به `/en` یا `/fa` ریدایرکت می‌شود که هر دو 404 هستند. |
| 9 | هیچ `next.config.*` وجود ندارد. | اختیاری ولی توصیه‌شده: یک `next.config.ts` اضافه کنید (مثلاً `poweredByHeader: false`) و build را دوباره بررسی کنید. هیچ بخشی از این راهنما به آن وابسته نیست. |

وضعیت فعلی `npm test`: ۷۱۵ تست، ۷۱۴ موفق، ۱ ناموفق (آیکون گم‌شده در بالا). تست تمیز،
`npx tsc --noEmit` بدون خطا و `npm run build` موفق را شرط استقرار بدانید.

---

## ۱. پیش‌نیازها

| مؤلفه | نیازمندی | توضیح |
| --- | --- | --- |
| سیستم‌عامل | Ubuntu 22.04 LTS یا 24.04 LTS (معادل Debian 12 هم کار می‌کند) | دستورها با `apt`/`systemd` نوشته شده‌اند. |
| Node.js | **>= 24** (روی 26.x بررسی شده) | ماژول `node:sqlite` درون‌ساخت است. نسخه‌های 22.5–22.12 و 23.0–23.3 فقط با `--experimental-sqlite` کار می‌کنند که `scripts/node-run.mjs` خودکار اضافه می‌کند. **Node 20 پشتیبانی نمی‌شود** — `node:sqlite` ندارد و پرچم هم کاری نمی‌کند. |
| npm | >= 10 | همراه Node 24 می‌آید. |
| nginx | بسته توزیع | روی Ubuntu 22.04 نسخه ۱.۱۸، روی 24.04 نسخه ۱.۲۴. |
| TLS | `certbot` و `python3-certbot-nginx` | تمدید با تایمر systemd بسته انجام می‌شود. |
| سایر | `git`، `curl`، `ufw`، `rsync` (اختیاری برای نسخه بیرونی) | نه سرور دیتابیس، نه کلید API، نه فراخوانی بیرونی در زمان اجرا. |

### ۱.۱ نصب Node 24 (روش NodeSource — توصیه‌شده برای سرویس systemd)

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg
curl -fsSL https://deb.nodesource.com/setup_24.x -o /tmp/nodesource_setup.sh
sudo -E bash /tmp/nodesource_setup.sh
sudo apt-get install -y nodejs
node -v && npm -v
```

نتیجه: باینری `/usr/bin/node` که در یونیت systemd پایین‌تر استفاده می‌شود.

### ۱.۱b روش جایگزین: nvm (به‌ازای کاربر، برای سرویس توصیه نمی‌شود)

```bash
sudo -u cookella -H bash -lc 'curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash'
sudo -u cookella -H bash -lc 'source "$HOME/.nvm/nvm.sh" && nvm install 24 && nvm alias default 24'
```
(آخرین نسخه نصب‌کننده را در https://github.com/nvm-sh/nvm/releases ببینید و همان را جایگزین کنید.)

اگر nvm را انتخاب کنید، باینری در `/home/cookella/.nvm/versions/node/v24.<x>.y/bin/node` است؛ همان
مسیر را در `ExecStart` بگذارید **و** در یونیت `ProtectHome=no` قرار دهید، چون یونیت زیر در غیر این
صورت `/home` را پنهان می‌کند. همین دلیل توصیه به NodeSource است.

### ۱.۲ بررسی ماژول SQLite

```bash
node -e "require('node:sqlite')" && echo "node:sqlite OK: $(node -v)"
```

خروجی خالی با کد ۰ یعنی `node:sqlite` قابل import است. خطای
`ERR_UNKNOWN_BUILTIN_MODULE` یا «no such built-in module» یعنی نسخه Node قدیمی است — ادامه ندهید.

اگر مجبورید روی 22.5–22.12 یا 23.0–23.3 بمانید، همین بررسی از طریق لانچر کار می‌کند:

```bash
node scripts/node-run.mjs -e "require('node:sqlite')"
# prints: node:sqlite import OK (Node v22.x.y)
```

### ۱.۳ ابزارها

```bash
sudo apt-get install -y nginx certbot python3-certbot-nginx ufw git curl
```

---

## ۲. کاربر سیستمی اختصاصی

سرویس هرگز نباید با root اجرا شود. کاربر سیستمی بدون شل ورود بسازید:

```bash
sudo useradd --system --home-dir /var/lib/cookella --shell /usr/sbin/nologin cookella
id cookella
```

از این پس `/var/lib/cookella` هم `HOME` است و هم ریشه داده‌ها. کش npm در
`/var/lib/cookella/.npm` می‌نشیند؛ اگر خواستید، بعد از نصب‌ها با
`sudo -u cookella npm cache clean --force` آزادش کنید.

---

## ۳. چیدمان پوشه‌ها

```text
/opt/cookella/                  # git checkout, app code, node_modules, .next build output
  ├── data -> /var/lib/cookella # symlink: uploads + default DB + default backups
  ├── node_modules/
  └── .next/
/var/lib/cookella/              # all persistent state (on the data disk/volume)
  ├── cookella.db               # SQLite (WAL mode; -wal/-shm appear while the app runs)
  ├── uploads/                  # user uploads (5 MiB max per file, subfolders kind/yyyy/mm)
  ├── backups/                  # cookella-<timestamp>.db snapshots
  └── .npm/                     # npm cache (can be pruned)
/etc/cookella/cookella.env      # environment file, root:cookella 0640
```

ساخت و تعیین مجوزها:

```bash
sudo install -d -o cookella -g cookella -m 750 /opt/cookella
sudo install -d -o cookella -g cookella -m 750 /var/lib/cookella \
  /var/lib/cookella/uploads /var/lib/cookella/backups
sudo install -d -o root -g cookella -m 750 /etc/cookella
```

**چرا symlink برای `data` مهم است.** `COOKELLA_DB` فقط دیتابیس را جابه‌جا می‌کند. دو مسیر دیگر
نسبت به ریشه سورس ثابت‌اند و **هیچ** متغیر محیطی برایشان وجود ندارد:

- آپلودها: `DEFAULT_UPLOAD_ROOT = <repo>/data/uploads` (در `src/server/domain/security/uploads.ts`)
- پشتیبان پیش‌فرض: `<repo>/data/backups` (در `scripts/backup.ts`، با `--dir` قابل تغییر)

اگر `/opt/cookella/data` را به `/var/lib/cookella` symlink کنید، دیتابیس و آپلودها و پشتیبان‌ها
روی یک والیوم قرار می‌گیرند؛ که همان چیزی است که برای snapshot و محاسبه فضای دیسک می‌خواهید.

هشدار: `data/` یک الگوی gitignore از نوع پوشه است، بنابراین این symlink در `git status` به‌عنوان
فایل ردیابی‌نشده دیده می‌شود. این طبیعی است — هرگز commit نکنید. اگر درخت کاری تمیز برای جریان
استقرارتان ضروری است، symlink را حذف کنید و آپلودها را در `/opt/cookella/data/uploads` نگه دارید
(باز هم درست کار می‌کند، فقط روی والیوم داده نیست) و `COOKELLA_DB` و `--dir` را به
`/var/lib/cookella` تنظیم کنید.

---

## ۴. گرفتن کد

```bash
sudo -u cookella git clone https://github.com/ehssanehs/cookella.git /opt/cookella
cd /opt/cookella
sudo -u cookella git checkout main          # or the reviewed release commit
sudo -u cookella git rev-parse HEAD | sudo tee /var/lib/cookella/DEPLOYED_COMMIT
sudo -u cookella rm -rf .npm               # committed npm cache in the PR; safe to remove
sudo -u cookella ln -s /var/lib/cookella /opt/cookella/data
```

اگر `/opt/cookella` از قبل وجود دارد و خالی نیست، `git clone` شکست می‌خورد؛ جای دیگر clone کنید و
درخت را با `rsync` منتقل کنید. هرگز پوشه کاری با تغییرات محلی را استقرار ندهید.

---

## ۵. فایل محیطی

```bash
sudo tee /etc/cookella/cookella.env >/dev/null <<'EOF'
NODE_ENV=production
COOKELLA_DB=/var/lib/cookella/cookella.db
NEXT_TELEMETRY_DISABLED=1
PORT=3000
EOF
sudo chown root:cookella /etc/cookella/cookella.env
sudo chmod 640 /etc/cookella/cookella.env
```

- `COOKELLA_DB` توسط `scripts/db-migrate.mjs`، `scripts/seed.ts`، لودر دیتابیس بخش discovery و
  همه مسیرهای API که SQLite را باز می‌کنند خوانده می‌شود.
- `NODE_ENV=production` را فقط در **زمان اجرا** تنظیم کنید. هنگام `npm ci` آن را export نکنید:
  در آن حالت `devDependencies` نصب نمی‌شود و `next build` به `typescript` و بسته‌های `@types/*`
  نیاز دارد.
- امروز هیچ secret ای برای تنظیم وجود ندارد (نه سرویس بیرونی، نه کلید API). هر وقت اضافه شد،
  آن را در همین فایل نگه دارید — نه در مخزن.

---

## ۶. نصب وابستگی‌ها

نصب را با کاربر `cookella` اجرا کنید تا درخت کد و `.next` متعلق به کاربر سرویس بماند:

```bash
cd /opt/cookella
sudo -u cookella npm ci
sudo -u cookella npm cache clean --force   # optional: reclaim /var/lib/cookella/.npm
```

`npm ci` (نه `npm install`) دستور استقرار است: دقیقاً همان چیزی را نصب می‌کند که
`package-lock.json` قفل کرده و در هر ناسازگاری شکست می‌خورد.

---

## ۷. دیتابیس: migrate و سپس (اختیاری) seed

```bash
cd /opt/cookella
sudo -u cookella npm run db:migrate
```

خروجی مورد انتظار: JSON با `"database": "/var/lib/cookella/cookella.db"`، `"applied"` شامل
`0001_…` تا `0008_…` روی دیتابیس تازه، و `"skipped": []`. در اجرای دوباره `applied` خالی است و
`skipped` هر هشت نسخه را نشان می‌دهد. اجرای دوباره همیشه بی‌خطر است: مهاجرت‌ها مرتب،
تراکنشی و idempotent هستند، هر ردیف اعمال‌شده checksum دارد و ویرایش فایل `.sql` اعمال‌شده با
`MIGRATION_CHECKSUM_MISMATCH` رد می‌شود.

seed فقط برای داده نمونه/دمو است و حساب‌های دمو با رمزهای عمومی‌شده می‌سازد:

```bash
cd /opt/cookella
sudo -u cookella npm run db:migrate            # make sure the schema is current first
sudo -u cookella npm run seed -- --dry-run     # report counts, data changes rolled back
sudo -u cookella npm run seed                  # upsert the sample catalogue + demo accounts
```

توجه: `--dry-run` حالت فقط‌خواندنی نیست — مهاجرت‌های **ساختار** را واقعاً اعمال می‌کند و فقط
تغییرات داده را برمی‌گرداند، و مثل یک seed واقعی به دیتابیس دسترسی نوشتن لازم دارد. اول
`db:migrate` را اجرا کنید تا dry-run جز گزارش چیزی تغییر ندهد.

`npm run seed` ابتدا مهاجرت‌های معوق را اعمال می‌کند و بعد بر اساس slug و ایمیل ثابت upsert
می‌کند؛ پس اجرای دوباره چیزی درج یا به‌روز نمی‌کند
(`inserted: 0, updated: 0, unchanged: N`).

**هشدار دوم:** upsert مربوط به seed برای هر حساب `@cookella.example` مقدار `status: 'active'` و
هش رمز seed‌شده را می‌نویسد. اجرای دوباره‌اش همان شش حساب دمو را که تعلیق کرده بودید دوباره
فعال می‌کند — از جمله `admin@cookella.example`. بعد از سخت‌سازی محیط تولید، هر بار
`npm run seed` را اجرا کردید بلافاصله دستور تعلیق بالا را تکرار کنید (جزئیات در
`05-updates-and-maintenance.md` بخش ۵).

**هشدار محیط تولید.** seed این حساب‌ها را می‌سازد، با رمزهایی که در README عمومی مستند شده است:

| نشانی | نقش | رمز |
| --- | --- | --- |
| `admin@cookella.example` | super_admin | `CookellaAdmin!2026` |
| `editor@cookella.example` | editor | `CookellaDemo!2026` |
| `moderator@cookella.example` | moderator | `CookellaDemo!2026` |
| `translator@cookella.example` | translator | `CookellaDemo!2026` |
| `demo@cookella.example` | user | `CookellaDemo!2026` |
| `chef@cookella.example` | creator | `CookellaDemo!2026` |

پیش از عمومی کردن سایت:

۱. حساب خودتان را از `/en/register` (یا `/fa/register`) بسازید،
۲. ارتقایش دهید:
`update users set role='super_admin' where email='you@your-domain';` (ورود فقط با
`status='active'` ممکن است و این مقدار پیش‌فرض است)،
۳. حساب‌های دمو را تعلیق کنید (ورود هر وضعیتی جز `status='active'` را رد می‌کند):

```bash
cd /opt/cookella
sudo -u cookella node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.env.COOKELLA_DB || "/var/lib/cookella/cookella.db");
const r = db.prepare("UPDATE users SET status = ? WHERE email LIKE ? AND role <> ?")
            .run("suspended", "%@cookella.example", "super_admin");
console.log("suspended:", r.changes);
db.close();'
```

هرگز رمز مستندشده ادمین را از اینترنت در دسترس نگذارید. اگر به کاتالوگ نمونه نیاز ندارید، اصلاً
`npm run seed` را اجرا نکنید و اولین ادمین را با `/en/register` و همان `UPDATE` بسازید.

---

## ۸. ساخت (build)

```bash
cd /opt/cookella
sudo -u cookella npm run pwa:build     # manifests, icons, versioned sw.js, pwa-build.json
sudo -u cookella npm run build         # target state: PWA build + a real `next build`
```

اگر شکاف شماره ۴ هنوز باز است، `npm run build` فقط دارایی‌های PWA را می‌نویسد. تا رفع آن، ادعا
نکنید که برنامه قابل استقرار است؛ دستور موقت صادقانه `sudo -u cookella npx next build` است (که
بدون شکاف شماره ۱ هم شکست می‌خورد).

خروجی‌هایی که پس از یک Next build موفق باید ببینید: `.next/BUILD_ID`، `.next/server/` و جدول
مسیرها که Next چاپ می‌کند. فایل `public/pwa-build.json` مقدار `cacheVersion`
(`cookella-v<hash>`)، `precacheUrls`، `serviceWorker` و manifestها را گزارش می‌دهد.

مرحله PWA قطعی است: اجرای دوباره با ورودی‌های یکسان فایل‌های بایت‌به‌بایت یکسان می‌سازد و نسخه کش
`sw.js` یک SHA-256 از فهرست precache به‌علاوه همان فایل‌هاست. این نسخه به build id مربوط به Next
گره نخورده است — بخش ۵ سند `05-updates-and-maintenance.md` را ببینید.

---

## ۹. یونیت systemd

`/etc/systemd/system/cookella.service`:

```ini
[Unit]
Description=Cookella (Next.js) on 127.0.0.1:3000
Documentation=https://github.com/ehssanehs/cookella
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=cookella
Group=cookella
WorkingDirectory=/opt/cookella
EnvironmentFile=/etc/cookella/cookella.env
Environment=HOME=/var/lib/cookella
Environment=NODE_ENV=production

# Node >= 24 from NodeSource. Confirm with: command -v node
ExecStart=/usr/bin/node /opt/cookella/node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3000

Restart=always
RestartSec=5
TimeoutStopSec=30
KillSignal=SIGTERM
LimitNOFILE=65535

NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=full
ProtectHome=yes
ReadWritePaths=/var/lib/cookella

StandardOutput=journal
StandardError=journal
SyslogIdentifier=cookella

[Install]
WantedBy=multi-user.target
```

توضیح‌ها:

- `ExecStart` مستقیم CLI مربوط به Next را اجرا می‌کند تا `SIGTERM` به خود سرور برسد، نه به پوسته
  npm. دستور `next start` پرچم‌های `-H` (نام میزبان) و `-p` (پورت) را می‌پذیرد؛ نام میزبان
  پیش‌فرض `0.0.0.0` است، پس `127.0.0.1` را صریح گذاشته‌ایم. بعد از رفع شکاف شماره ۵ می‌توانید از
  `ExecStart=/usr/bin/npm start` هم استفاده کنید — کار می‌کند، ولی یک پروسه npm جلوی Node اضافه
  می‌کند.
- `ProtectSystem=full` مسیرهای `/usr`، `/boot` و `/etc` را فقط‌خواندنی می‌کند و `/opt` و
  `/var/lib/cookella` را نوشتنی نگه می‌دارد (Next کش زمان اجرا را زیر `.next` می‌نویسد). از
  حالت `strict` بدون افزودن `/opt/cookella/.next` به `ReadWritePaths` استفاده نکنید.
- NodeSource نسخه Node را در `/usr/bin` می‌گذارد؛ نصب nvm زیر `/home` با `ProtectHome=yes`
  ناسازگار است (بخش ۱.۱b).

فعال‌سازی و اجرا:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cookella
sleep 3
systemctl is-active cookella
systemctl status cookella --no-pager
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/
```

در وضعیت هدف انتظار می‌رود: `/` کد `307` برگرداند (زبان را از کوکی/هدر `Accept-Language` تشخیص
می‌دهد و به `/en` یا `/fa` ریدایرکت می‌کند) و `/en` وقتی صفحه اصلی اضافه شود `200` بدهد. تا وقتی
شکاف‌های ۱ و ۸ باز هستند، برای `/en` مقدار `404` و برای build شکست انتظار می‌رود — این ایراد
استقرار شما نیست.

لاگ‌ها:

```bash
journalctl -u cookella -n 100 --no-pager
journalctl -u cookella -f
```

---

## ۱۰. پروکسی معکوس nginx

`/etc/nginx/sites-available/cookella`:

```nginx
upstream cookella_app {
    server 127.0.0.1:3000;
    keepalive 16;
}

server {
    listen 80;
    listen [::]:80;
    server_name cookella.example.com;

    location /.well-known/acme-challenge/ {
        root /var/www/html;
    }

    location / {
        return 301 https://$host$request_uri;
    }
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name cookella.example.com;

    ssl_certificate     /etc/letsencrypt/live/cookella.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/cookella.example.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:SSL:10m;
    ssl_session_timeout 1d;

    # 5 MiB user uploads + multipart overhead. NOTE: AI recognition input
    # photos are accepted up to 8 MiB by the app (MAX_RECOGNITION_BYTES),
    # so 9m is required if that feature is enabled; use 6m if it is not.
    client_max_body_size 9m;

    access_log /var/log/nginx/cookella.access.log;
    error_log  /var/log/nginx/cookella.error.log;

    gzip on;
    gzip_types text/plain text/css application/javascript application/json image/svg+xml;
    gzip_min_length 1024;

    # Hashed Next assets: safe to cache forever. Never proxy-cache HTML.
    location /_next/static/ {
        proxy_pass http://cookella_app;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Connection "";
        add_header Cache-Control "public, max-age=31536000, immutable";
        access_log off;
    }

    # Service worker must always be revalidated so clients can pick up a new
    # cache version; do not cache it.
    location = /sw.js {
        proxy_pass http://cookella_app;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Connection "";
        add_header Cache-Control "no-cache, max-age=0, must-revalidate";
    }

    # Manifests, icons and static PWA assets.
    location ~ ^/(manifest\.(webmanifest|en\.webmanifest|fa\.webmanifest)|icons/|styles/|scripts/|offline\.html|pwa-build\.json)$ {
        proxy_pass http://cookella_app;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Connection "";
        add_header Cache-Control "public, max-age=3600";
    }

    # User uploads: served by the app from /var/lib/cookella/uploads.
    location /api/uploads/ {
        proxy_pass http://cookella_app;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
        add_header Cache-Control "public, max-age=86400";
    }

    # API and everything else: never cached.
    location / {
        proxy_pass http://cookella_app;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Port $server_port;
        proxy_set_header Connection "";
        proxy_redirect off;

        proxy_connect_timeout 5s;
        proxy_send_timeout 60s;
        proxy_read_timeout 60s;

        add_header Cache-Control "no-store";
    }
}
```

فعال‌سازی و گرفتن گواهی:

```bash
sudo ln -s /etc/nginx/sites-available/cookella /etc/nginx/sites-enabled/cookella
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx

# TLS (creates the cert paths referenced above)
sudo certbot --nginx -d cookella.example.com --redirect --agree-tos -m admin@example.com
```

نکته ترتیب کار: اگر بلوک `listen 443` به گواهی‌ای اشاره کند که هنوز ساخته نشده، `nginx -t` شکست
می‌خورد. یا اول گواهی را بسازید (`sudo certbot certonly --standalone -d cookella.example.com` و
توقف nginx برای چالش)، یا کانفیگ را با بلوک `listen 443` کامنت‌شده فعال کنید، `certbot --nginx`
را اجرا کنید (مسیرهای `/etc/letsencrypt/live/...` را خودش اضافه می‌کند) و بعد بلوک را از کامنت
درآورید.

اشتباه‌های رایج در عمل:

- روی Ubuntu 22.04 نسخه nginx 1.18 است و شکل `listen 443 ssl http2;` درست است؛ `http2 on;` در
  آن نسخه پشتیبانی نمی‌شود. روی nginx >= 1.25.1 بهتر است `listen 443 ssl;` به‌همراه `http2 on;`
  باشد.
- `add_header` در بلوک `location` دستورهای `add_header` ارث‌بری‌شده از `server` را دور می‌ریزد.
  اگر HSTS اضافه می‌کنید، آن را در هر بلوکی که هدر اختصاصی دارد تکرار کنید یا بیرون از بلوک‌ها
  بگذارید.
- یونیت به `127.0.0.1:3000` گوش می‌دهد و nginx از طریق loopback به آن می‌رسد. هرگز پورت ۳۰۰۰ را
  در دیوار آتش باز نکنید.

---

## ۱۱. دیوار آتش

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable
sudo ufw status verbose
```

پورت ۳۰۰۰ برای بیرون بسته می‌ماند. بررسی کنید چه چیزی در حال گوش دادن است:

```bash
ss -ltnp | grep -E ':3000|:80|:443'
```

---

## ۱۲. مجوز فایل‌ها

```bash
sudo chown -R cookella:cookella /opt/cookella /var/lib/cookella
sudo chmod 750 /opt/cookella /var/lib/cookella /var/lib/cookella/uploads /var/lib/cookella/backups
sudo chmod 640 /var/lib/cookella/cookella.db          # if it already exists
sudo chmod 750 /etc/cookella && sudo chmod 640 /etc/cookella/cookella.env
```

قاعده‌های کلی:

- **پوشه** دیتابیس باید برای کاربر سرویس نوشتنی باشد، نه فقط خود فایل: حالت WAL فایل‌های
  `cookella.db-wal` و `cookella.db-shm` را کنار آن می‌سازد.
- `uploads/` و `backups/` باید برای `cookella` نوشتنی باشند؛ snapshotهای پشتیبان با umask همان
  اسکریپت ساخته می‌شوند، پس پوشه را روی `750` نگه دارید.
- هرگز `npm run seed` یا `db:migrate` را «برای اطمینان» با root اجرا نکنید: فایل‌های متعلق به
  root می‌ماند و سرویس نمی‌تواند در آن‌ها بنویسد. همیشه `sudo -u cookella` را به کار ببرید.
- اگر با `umask 077` سخت‌سازی کرده‌اید، `chmod -R u+rwX,g+rX /opt/cookella/public` را هم اجرا
  کنید.

---

## ۱۳. لاگ و چرخش آن

سرویس در journald لاگ می‌کند (`StandardOutput=journal`)، پس فایل لاگ برنامه‌ای برای چرخش وجود
ندارد. journald را با حجم یا زمان محدود کنید:

```bash
sudo tee /etc/systemd/journald.conf.d/cookella.conf >/dev/null <<'EOF'
[Journal]
SystemMaxUse=500M
MaxRetentionSec=14day
EOF
sudo systemctl restart systemd-journald
```

پرس‌وجوهای پرکاربرد:

```bash
journalctl -u cookella --since "1 hour ago" --no-pager
journalctl -u cookella -p err --since today
journalctl -u cookella -n 200 --no-pager -o short-iso
```

لاگ‌های nginx (`/var/log/nginx/cookella.*.log`) با logrotate توزیع چرخش می‌یابند
(`/etc/logrotate.d/nginx`، هفتگی، ۱۴ روز). اگر لاگ دسترسی در سطح برنامه لازم دارید، آن را در
nginx اضافه کنید — خود برنامه لاگ درخواست‌ها را در فایل نمی‌نویسد.

برای دیدن یک پروسه بلندمدت هنگام اشکال‌زدایی، `journalctl -u cookella -f` را به اجرای تعاملی روی
سرور ترجیح دهید.

---

## ۱۴. پشتیبان‌گیری

`npm run backup` یک snapshot تک‌فایلی همراه با بررسی یکپارچگی می‌نویسد (`VACUUM INTO`، پس محتوای
WAL هم داخلش است و فایل جانبی `-wal`/`-shm` تولید نمی‌شود) با نام
`cookella-<YYYY-MM-DDTHH-MM-SS-mmmZ>.db`، و گزارش JSON با `backupPath`، `filename`،
`sizeBytes`، `integrity: "ok"` چاپ می‌کند و در خطا با کد غیرصفر خارج می‌شود. پرچم‌ها: `--db` و
`--dir`.

```bash
cd /opt/cookella
sudo -u cookella npm run backup -- --db /var/lib/cookella/cookella.db --dir /var/lib/cookella/backups
```

اسکریپت‌ها **پرچم نگه‌داشت (retention) ندارند**. نگه‌داشت وظیفه cron شماست.

`/etc/cron.d/cookella-backup`:

```cron
SHELL=/bin/sh
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# Nightly integrity-checked snapshot at 02:30, output to the journal.
30 2 * * * root cd /opt/cookella && runuser -u cookella -- env HOME=/var/lib/cookella /usr/bin/npm run backup -- --db /var/lib/cookella/cookella.db --dir /var/lib/cookella/backups 2>&1 | logger -t cookella-backup

# Retention: delete snapshots older than 14 days, daily at 03:15.
15 3 * * * root find /var/lib/cookella/backups -type f -name 'cookella-*.db' -mtime +14 -delete
```

- `runuser -u cookella` دستور را بدون شل ورود (که nologin است) اجرا می‌کند؛ به همین دلیل
  `--shell /usr/sbin/nologin` کار cron را نمی‌شکند.
- آزمایش کنید:
  `runuser -u cookella -- env HOME=/var/lib/cookella /usr/bin/npm run backup -- --db /var/lib/cookella/cookella.db --dir /var/lib/cookella/backups`
  و بعد `sudo journalctl -t cookella-backup -n 20`.
- کپی snapshotها بیرون از سرور (اختیاری ولی توصیه‌شده):
  `rsync -a --delete /var/lib/cookella/backups/ backup@offsite:/srv/cookella-backups/` — همان
  نام‌گذاری و قواعد نگه‌داشت را حفظ می‌کند.
- آپلودها **در** snapshot دیتابیس نیستند. جدای از آن پشتیبان بگیرید — بخش «نگه‌داشت داده
  آپلودها» در `05-updates-and-maintenance.md`.

---

## ۱۵. رویه بازیابی

`npm run restore -- <backup-file> [--db <path>]` ابتدا snapshot را با `PRAGMA integrity_check`
می‌سنجد، نسخه‌ای موقت کنار دیتابیس زنده می‌سازد، دوباره بررسی می‌کند، اتمیک روی فایل زنده
تغییر نام می‌دهد و فایل‌های جانبی قدیمی `-wal`/`-shm`/`-journal` را پاک می‌کند. اگر پشتیبان
گم‌شده یا خراب باشد، پیش از دست زدن به فایل زنده شکست می‌خورد.

**اول سرویس را متوقف کنید** — اتصال‌های باز همچنان به فایل جایگزین‌شده اشاره می‌کنند.

```bash
sudo systemctl stop cookella

cd /opt/cookella
sudo -u cookella npm run restore -- /var/lib/cookella/backups/cookella-2026-12-30T02-30-00-000Z.db \
  --db /var/lib/cookella/cookella.db

sudo systemctl start cookella
sleep 3 && systemctl is-active cookella
```

نکته‌ها:

- مسیر به‌صورت positional یا با `--backup <file>` معادل است؛ مقدار پیش‌فرض `--db` مسیر
  `data/cookella.db` است (یعنی با symlink همین `/var/lib/cookella/cookella.db`)، پس `--db` را
  صریح بنویسید.
- در گزارش بازیابی، `removedSidecars` مسیر فایل‌های جانبی پاک‌شده را نشان می‌دهد؛ ممکن است وجود
  نداشته باشند، که مشکلی نیست.
- بازیابی snapshot **قدیمی‌تر** همه نوشته‌های پس از آن را دور می‌ریزد. پیش از آن یک پشتیبان تازه
  بگیرید (`npm run backup`) تا وضعیت فعلی هم قابل برگشت باشد.
- بعد از بازیابی snapshot قدیمی‌تر، پیش از شروع سرویس `npm run db:migrate` را اجرا کنید (بی‌خطر و
  idempotent) در صورتی که کد به مهاجرت‌های جدیدتر از snapshot نیاز داشته باشد.
- اگر بازیابی شکست بخورد، دیتابیس زنده دست‌نخورده می‌ماند — کد خطا را ببینید
  (`RESTORE_BACKUP_NOT_FOUND`، `RESTORE_BACKUP_CORRUPT`، `RESTORE_FAILED`) و با فایل بررسی‌شده
  دوباره اجرا کنید.

---

## ۱۶. چک‌لیست بررسی پس از استقرار

این دستورها را بعد از هر استقرار اجرا کنید. نتایج مورد انتظار برای وضعیت هدف است (شکاف‌ها
بسته شده).

```bash
# 1. Service and port
systemctl is-active cookella
ss -ltnp | grep 127.0.0.1:3000

# 2. Local HTTP before nginx is in the picture
curl -sS -o /dev/null -w 'root    %{http_code}\n' http://127.0.0.1:3000/
curl -sS -o /dev/null -w 'en      %{http_code}\n' http://127.0.0.1:3000/en
curl -sS -o /dev/null -w 'fa      %{http_code}\n' http://127.0.0.1:3000/fa

# 3. Public URLs through nginx + TLS
curl -sSI https://cookella.example.com/ | head -5
curl -sSI https://cookella.example.com/en | head -5          # expect 200, text/html
curl -sSI https://cookella.example.com/fa | head -5          # expect 200, lang/dir=rtl in body
curl -sS  https://cookella.example.com/fa | grep -o 'dir="rtl"' | head -1

# 4. A recipe page and the Persian route
curl -sS -o /dev/null -w 'en/recipes %{http_code}\n' https://cookella.example.com/en/recipes/persian-saffron-rice
curl -sS -o /dev/null -w 'fa/recipes %{http_code}\n' https://cookella.example.com/fa/recipes/persian-saffron-rice

# 5. API behaviour (JSON, auth required)
curl -sS -i https://cookella.example.com/api/cookbook | head -5           # expect 401 UNAUTHORIZED
curl -sS -i -X POST https://cookella.example.com/api/auth/login \
  -H 'content-type: application/json' -d '{}' | head -8                  # expect 400 VALIDATION_ERROR
curl -sS -o /dev/null -w 'uploads 404 %{http_code}\n' https://cookella.example.com/api/uploads/unknown

# 6. PWA artifacts
curl -sS -o /dev/null -w 'sw        %{http_code}\n' https://cookella.example.com/sw.js
curl -sS -o /dev/null -w 'icon-192  %{http_code}\n' https://cookella.example.com/icons/icon-192.png
curl -sS -o /dev/null -w 'manifest  %{http_code}\n' https://cookella.example.com/manifest.webmanifest
curl -sS https://cookella.example.com/pwa-build.json | grep cacheVersion

# 7. SEO routes (only after sitemap.ts / robots.ts are added)
curl -sS -o /dev/null -w 'sitemap   %{http_code}\n' https://cookella.example.com/sitemap.xml
curl -sS -o /dev/null -w 'robots    %{http_code}\n' https://cookella.example.com/robots.txt

# 8. Data and logs
ls -l /var/lib/cookella /var/lib/cookella/backups
journalctl -u cookella -p err --since "1 hour ago" --no-pager
```

بررسی دستی هم لازم است: با حساب ادمین خودتان (نه حساب دمو) در `/en/login` وارد شوید، یک صفحه
دستور پخت، حالت آشپزی (cook mode) و یک لیست خرید را باز کنید؛ مطمئن شوید `/fa` راست‌به‌چپ رندر
می‌شود و `/fa/login` به همان handler ارسال می‌کند.

اجرای کامل تست‌ها روی سرور (اختیاری، نیازمند نصب `devDependencies` با `npm ci`):

```bash
cd /opt/cookella && sudo -u cookella npm test
npx tsc --noEmit
```

---

## ۱۷. به‌روزرسانی و بازگشت (خلاصه)

رویه کامل — پشتیبان پیش از به‌روزرسانی، قواعد مهاجرت، بررسی نسخه کش و پنجره بازگشت — در
`05-updates-and-maintenance.md` است. خلاصه:

```bash
# before anything
cd /opt/cookella && sudo -u cookella npm run backup && sudo -u cookella git rev-parse HEAD

# update
sudo -u cookella git fetch --all && sudo -u cookella git checkout <release-sha>
sudo -u cookella npm ci
sudo -u cookella npm run db:migrate
sudo -u cookella npm run pwa:build && sudo -u cookella npm run build
sudo systemctl restart cookella

# rollback (binary + data)
sudo systemctl stop cookella
sudo -u cookella git checkout <previous-sha> && sudo -u cookella npm ci
sudo -u cookella npm run pwa:build && sudo -u cookella npm run build
sudo -u cookella npm run restore -- /var/lib/cookella/backups/<pre-update-snapshot>.db --db /var/lib/cookella/cookella.db
sudo systemctl start cookella
```

مهاجرت‌ها یک‌طرفه‌اند: اجراکننده هیچ گام `down` ندارد و فایل‌های اعمال‌شده ویرایش‌شده را رد
می‌کند؛ پس بازگشت از نسخه‌ای که ساختار را تغییر داده فقط با بازیابی snapshot پیش از به‌روزرسانی
ممکن است (با پذیرش از دست رفتن نوشته‌های پس از snapshot).

---

## ۱۸. عیب‌یابی

| نشانه | علت | راه‌حل |
| --- | --- | --- |
| `next build` با خطای *«page.tsx doesn't have a root layout»* برای همه مسیرها (`src/app/[locale]/page.tsx` و `src/app/page.tsx`) | فایل `src/app/layout.tsx` وجود ندارد (شکاف ۱) | لایه ریشه را با `<html lang dir>` اضافه کنید و دوباره build بگیرید. این شکاف کد است، نه ایراد استقرار. |
| `npm test` با خطای فایل گم‌شده `public/icons/icon-192.png` شکست می‌خورد (۱ از ۷۱۵ تست) | فایل‌های `public/icons/*.png` تولید می‌شوند ولی ردیابی نمی‌شوند (شکاف ۶) | `npm run pwa:build` را اجرا کنید (یا چهار PNG را commit کنید). تا رفع شکاف ۴، `npm run build` به‌تنهایی آن‌ها را نمی‌سازد. |
| `next build` با خطای `useState`/`useEffect` یا «hooks» شکست می‌خورد | کامپوننتی که بعداً اضافه شده هوک دارد ولی دایرکتیو ندارد (سه کامپوننت موجود `'use client'` دارند) | `'use client'` را خط اول آن ماژول بگذارید. |
| `npx tsc --noEmit` خطاهای TS2591/TS2307/TS2339 می‌دهد | `types`/`moduleResolution` در `tsconfig.json` (شکاف ۳) | `types: ["node"]` (یا حذف آرایه)، `moduleResolution: "bundler"` و نارو کردن دسترسی‌های union. |
| `npm start` پیام "Hello, cookella!" چاپ می‌کند یا بلافاصله خارج می‌شود | `start` هنوز به اسکلت `src/index.ts` اشاره دارد (شکاف ۵) | مستقیم CLI مربوط به Next را اجرا کنید (`ExecStart` در بخش ۹) یا اسکریپت را جایگزین کنید. |
| `SQLITE_CANTOPEN`، `SQLITE_READONLY` یا `EACCES: permission denied, open '…/cookella.db'` | کاربر سرویس نمی‌تواند دیتابیس را باز کند یا `-wal`/`-shm` بسازد؛ معمولاً فایل‌های متعلق به root از seed/migrate اجراشده با root | `sudo chown -R cookella:cookella /var/lib/cookella /opt/cookella`، `chmod 750` روی پوشه، و اجرای دوباره `db:migrate` با `cookella`. با `namei -l /var/lib/cookella/cookella.db` پوشه والد مسدودکننده را پیدا کنید. |
| `ENOENT` برای پوشه data / `ENOENT … data/uploads` / خطای «database file not found» در backup | `/var/lib/cookella`، `uploads/` یا `backups/` ساخته نشده یا symlink مربوط به `data` نیست | `install -d -o cookella -g cookella -m 750 /var/lib/cookella{/uploads,/backups}`، بازسازی `ln -s /var/lib/cookella /opt/cookella/data`، و `--db`/`--dir` را صریح بدهید. |
| `ERR_UNKNOWN_BUILTIN_MODULE` یا «Cannot find module 'node:sqlite'» | Node نسخه ۲۰ (یا کمتر از ۲۲.۵) است — پشتیبانی نمی‌شود | Node >= 24 نصب کنید (بخش ۱.۱) و `node -e "require('node:sqlite')"` را بررسی کنید. روی 22.5–22.12 / 23.0–23.3 اسکریپت‌ها را از طریق `scripts/node-run.mjs` اجرا کنید (اسکریپت‌های npm همین کار را می‌کنند). |
| `db:migrate` با `MIGRATION_CHECKSUM_MISMATCH` شکست می‌خورد | فایل `.sql` اعمال‌شده ویرایش شده است | مهاجرت‌های اعمال‌شده را هرگز ویرایش نکنید. فایل اصلی را برگردانید (مثلاً `git checkout <sha> -- src/db/migrations/000N_*.sql`) و برای تغییر ساختار مهاجرت جدید اضافه کنید. اگر دیتابیس کپی بازسازی‌شده است، از snapshot بازیابی کنید یا فایل را حذف کنید و دوباره migrate کنید. |
| `db:migrate` با `MIGRATION_OUT_OF_ORDER` شکست می‌خورد | مهاجرت تازه پیش از نسخه‌ای که قبلاً اعمال شده مرتب می‌شود | فایل تازه را طوری تغییر نام دهید که پس از آخرین نسخه اعمال‌شده مرتب شود؛ مهاجرت‌ها به ترتیب صعودی نام فایل اعمال می‌شوند. |
| nginx خطای **502 Bad Gateway** می‌دهد | برنامه روی `127.0.0.1:3000` گوش نمی‌دهد، در بوت کرش کرده یا یونیت فعال نیست | `systemctl status cookella`، `journalctl -u cookella -n 100`، `ss -ltnp | grep 3000`، `curl -v http://127.0.0.1:3000/`. یک Next build ناموجود یا مسدود (شکاف‌های ۱ تا ۵) باعث خروج فوری `next start` می‌شود — علت معمول همین است. |
| nginx خطای **413 Request Entity Too Large** در آپلود می‌دهد | `client_max_body_size` کمتر از حجم فایل است (آپلود عمومی ۵ MiB، ورودی تشخیص تصویری ۸ MiB) | مقدار را `client_max_body_size 9m;` بگذارید؛ اگر عمداً روی `6m` مانده‌اید، عکس‌های ورودی تشخیص تصویری بزرگ‌تر از حدود ۶ MiB در پروکسی رد می‌شوند. خود برنامه هم سقف ۵ MiB را اعمال می‌کند و خطای `FILE_TOO_LARGE` خودش را برمی‌گرداند. |
| آپلود فایلی کمتر از ۵ MiB با 413 **از خود برنامه** (نه nginx) رد می‌شود | ریشه آپلود نوشتنی نیست | `chown -R cookella:cookella /var/lib/cookella/uploads` و نگه‌داشتن پوشه روی `750`. |
| `systemctl start` با `status=203/EXEC` شکست می‌خورد | مسیر `ExecStart` اشتباه است (مسیر nvm یا جای دیگر Node) | با `command -v node` مسیر مطلق را پیدا کنید، در یونیت بگذارید و `systemctl daemon-reload` را اجرا کنید. |
| `Job for cookella.service failed … status=217/USER` | کاربر `cookella` وجود ندارد | `useradd` بخش ۲ را دوباره اجرا کنید. |
| ورود به‌صورت محلی کار می‌کند ولی نشست (session) پشت nginx حفظ نمی‌شود | کوکی نشست با `Secure` ساخته می‌شود و روی HTTP ساده ارسال نمی‌شود، یا Host اشتباه است | سایت را فقط روی HTTPS ارایه کنید (کوکی‌های نشست با `Secure` ساخته می‌شوند)؛ مطمئن شوید `Host` و `X-Forwarded-Proto` منتقل می‌شوند (در بخش ۱۰ همین‌طور است). |
| `next start` روی سرور کار می‌کند ولی بعد از استقرار صفحه‌های قدیمی دیده می‌شود | کش قدیمی service worker، یا کش‌شدن `/sw.js` در پروکسی میانی | بلوک `Cache-Control: no-cache` برای `/sw.js` را بررسی کنید، یک بار hard reload بزنید و `cacheVersion` در `pwa-build.json` را قبل و بعد مقایسه کنید. ناوبری‌ها network-first هستند، پس HTML کهنه انتظار نمی‌رود. |

برای هر موردی که در جدول نیست: `journalctl -u cookella -p err` را بخوانید، سپس روی خود سرور با
`curl -v http://127.0.0.1:3000/<path>` بازتولید کنید، پیش از دست زدن به nginx.
