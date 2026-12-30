# Cookella — به‌روزرسانی و نگه‌داری

> **به‌روزرسانی (کامیت `2dc55c0` روی `orchestrator/run-3qj038s6`):** موانع تحویل که در این راهنما توصیف شده‌اند رفع شدند — `npm test` برابر ۷۱۸/۷۱۸، `npx tsc --noEmit` صفر خطا، `npm run build` هر دو مرحلهٔ PWA و `next build` را اجرا می‌کند، و اجرای دود برای `/en`، `/fa`، `/en/countries`، `/fa/categories`، `/en/search`، `/en/recipes/ghormeh-sabzi`، `/robots.txt` و `/sitemap.xml` کد ۲۰۰ برگرداند و صفحهٔ فارسی `<html lang="fa" dir="rtl">` دارد. هرجا در این راهنما نوشته شده شکافی باز است، همان یافته‌ای است که از آن زمان بسته شده؛ فهرست کامل و شکاف‌های باقی‌مانده در `00-qa-code-review.md` بخش «وضعیت رفع» آمده است.


مکمل سند `02-deployment-linux.md`. آن سند سرور را توصیف می‌کند (کاربر `cookella`،
`/opt/cookella`، داده در `/var/lib/cookella`، یونیت systemd به‌نام `cookella`، nginx و TLS). این
سند درباره چیزی است که بعد از استقرار اول پیش می‌آید: نحوه رسیدن به‌روزرسانی‌ها، ترتیب ایمن
اعمال آن‌ها، مسیر بازگشت (rollback) و کارهای روزمره نگه‌داری.

> **اول این را بخوانید:** نسخه تحویل‌شده PR نه build می‌شود و نه اجرا (نبودِ
> `src/app/layout.tsx`، ۲۷۰ خطای `tsc`، اجرا نشدن
> `next build` توسط `npm run build`، باقی ماندن `npm start` روی اسکلت اولیه، ردیابی‌نشدن آیکون‌های
> PWA، ۱۹۴ فایل `.npm/_cacache` در مخزن، نبودِ صفحه اصلی `/en` و `/fa`). این موارد را پیش از هر
> برنامه‌ریزی برای انتشار رفع کنید. جزئیات و فهرست راه‌حل‌ها در
> `02-deployment-linux.md`، بخش «پیش از استقرار: شکاف‌های شناخته‌شده در تحویل فعلی» آمده است.

دستورهای بررسی‌شده‌ای که این سند بر آن‌ها تکیه دارد (پرچم از خود نسازید — اسکریپت‌ها فقط این‌ها
را می‌پذیرند):

| دستور | پرچم‌ها | رفتار |
| --- | --- | --- |
| `npm run db:migrate -- [--db <path>]` | `--db` | فایل‌های `.sql` معوق را از `src/db/migrations/` به ترتیب صعودی نام فایل اعمال می‌کند، هر کدام در یک تراکنش، همراه با checksum؛ `COOKELLA_DB` را می‌خواند. |
| `npm run seed -- [--db <path>] [--dry-run]` | `--db`، `--dry-run` | مهاجرت‌های معوق را اعمال می‌کند و بعد کاتالوگ نمونه و حساب‌های دمو را upsert می‌کند. `--dry-run` تغییرات داده را برمی‌گرداند (ولی ساختار را اعمال می‌کند). |
| `npm run backup -- [--db <path>] [--dir <path>]` | `--db`، `--dir` | snapshot با `VACUUM INTO` به‌همراه `PRAGMA integrity_check`؛ گزارش JSON؛ خروج غیرصفر در خطا. |
| `npm run restore -- <backup-file> [--db <path>]` | `--db` (یا `--backup <file>`) | بررسی یکپارچگی، ساخت نسخه موقت کنار هدف، جابه‌جایی اتمیک و حذف فایل‌های جانبی کهنه `-wal`/`-shm`/`-journal`. |
| `npm run pwa:build` | ندارد (اسکریپت `--out` و `--quiet` را هم می‌پذیرد) | بازسازی قطعی manifestها، آیکون‌ها، `sw.js` و `pwa-build.json`. |
| `npm run build` | ندارد | فعلاً فقط build مربوط به PWA را اجرا می‌کند؛ در وضعیت هدف یک `next build` واقعی هم به آن اضافه شده است. |

هیچ دستور `down`/`down:migrate`، هیچ پرچم نگه‌داشت برای پشتیبان‌ها و هیچ دستور پاک‌سازی آپلودها
وجود ندارد. هر چیزی که در این فهرست نیست در مخزن هم نیست.

---

## ۱. به‌روزرسانی‌ها چگونه می‌رسند

- کار روی شاخه‌هایی در `github.com/ehssanehs/cookella` به‌صورت PR انجام می‌شود (هماهنگ‌کننده برای
  هر مجموعه تغییر یک PR باز می‌کند؛ PR شماره ۱ همان شاخه تحویل
  `orchestrator/run-3qj038s6` است). نیازمندی‌ها در `docs/COOKELLA-PRODUCT-REQUIREMENTS.md` و
  مرجع رفتاری در `README.md` است.
- سرور **شاخه اصلی ادغام‌شده (main) یا یک commit بررسی‌شده و برچسب‌خورده** را مستقر می‌کند — نه
  شاخه PR، و هرگز فایل‌های ویرایش‌شده دستی. یک hotfix که روی سرور اعمال شود در pull بعدی از بین
  می‌رود و درخت مستقرشده را از commit بررسی‌شده جدا می‌کند.
- هر استقرار باید همراه این‌ها باشد: SHA کامیت، یادداشت‌های PR/نسخه، و اینکه آیا مهاجرت جدیدی
  اضافه شده (`src/db/migrations/000N_*.sql`) یا دارایی‌های `public/` عوض شده‌اند یا نه.
- اگر یادداشت‌های انتشار به‌ازای هر PR است (`CHANGELOG.md` هنوز در مخزن نیست)، SHA و یک خلاصه
  یک‌خطی را به‌عنوان بخشی از همان PR در `CHANGELOG.md` ثبت کنید — بخش ۱۲.

---

## ۲. پیش از به‌روزرسانی: پشتیبان و ثبت وضعیت فعلی

این کار را برای هر انتشار انجام دهید، حتی انتشارهای «کوچک».

```bash
cd /opt/cookella

# 1. Which commit is live?
sudo -u cookella git rev-parse HEAD | sudo tee /var/lib/cookella/PREVIOUS_COMMIT

# 2. Full backup of the database (VACUUM INTO; safe while the app is running)
sudo -u cookella npm run backup -- --db /var/lib/cookella/cookella.db --dir /var/lib/cookella/backups

# 3. Remember the snapshot name you will roll back to
ls -lt /var/lib/cookella/backups | head -5
```

نکته‌ها:

- snapshot هنگام اجرای سرویس هم سازگار است؛ `VACUUM INTO` صفحه‌هایی که هنوز در WAL هستند را هم
  برمی‌دارد. برای خود پشتیبان لازم نیست برنامه را متوقف کنید.
- آپلودها داخل آن نیستند (بخش ۹). اگر انتشار ممکن است آپلودها را دست بزند و به نقطه بازیابی کامل
  نیاز دارید، علاوه بر آن
  `rsync -a /var/lib/cookella/uploads/ /var/lib/cookella/uploads.pre-<sha>/` را هم اجرا کنید.
- بعد از fetch، این را هم ثبت کنید:
  `git diff --stat <PREVIOUS_COMMIT> <new-sha> -- src/db/migrations`؛ هر تغییری در آن مسیر یعنی
  بازگشت به snapshot مرحله ۲ نیاز دارد.

---

## ۳. اعمال به‌روزرسانی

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

ترتیب مهم است: اول migrate، بعد build و سپس اجرا، تا کد هرگز روی ساختار قدیمی‌تر اجرا نشود؛ و
build قبل از restart، تا سرور جدید روی خروجی جدید بالا بیاید. `npm ci` را **بدون**
`NODE_ENV=production` اجرا کنید (بخش ۵ سند استقرار) — build به `typescript` و `@types/*` نیاز
دارد که در `devDependencies` هستند.

از `git worktree`، `git clean -fdx` یا `rsync --delete` داخل `/opt/cookella` استفاده نکنید:
پوشه `data` یک symlink ردیابی‌نشده به `/var/lib/cookella` است و `git clean -fd` آن را حذف می‌کند
(خود داده روی والیوم می‌ماند؛ باید `ln -s /var/lib/cookella /opt/cookella/data` را بازسازی کنید و
تا آن زمان uploads و backups خالی به نظر می‌رسند).

---

## ۴. مهاجرت‌ها: فقط رو به جلو

اجراکننده در `src/lib/db/migrator.ts` پیش از اجرای هر SQL این‌ها را تضمین می‌کند:

- **تغییرناپذیری checksum** — اگر محتوای فایل `.sql` اعمال‌شده عوض شده باشد، اجرا با
  `MIGRATION_CHECKSUM_MISMATCH` شکست می‌خورد. مهاجرت‌ها تغییرناپذیرند؛ مهاجرت جدید اضافه کنید.
- **ترتیب صعودی** — فایل تازه‌ای که پیش از نسخه اعمال‌شده مرتب شود با `MIGRATION_OUT_OF_ORDER`
  رد می‌شود. فایل‌های تازه را `0009_…`، `0010_…` نام بگذارید، یعنی ادامه ترتیب موجود در
  `src/db/migrations/` (فعلاً `0001` تا `0008`).
- **نبود فایل از دست رفته** — نسخه اعمال‌شده‌ای که فایلش ناپدید شود با `MIGRATION_FILE_MISSING`
  شکست می‌خورد.
- **تراکنش به‌ازای هر مهاجرت** — مهاجرت ناموفق کامل برمی‌گردد و هیچ ردیفی برای آن در
  `schema_migrations` نمی‌ماند؛ مهاجرت‌های موفق قبلی اعمال‌شده باقی می‌مانند.

نتیجه‌ها برای بهره‌برداری:

- هیچ‌وقت مهاجرت اعمال‌شده را برای «اصلاح» ویرایش یا شماره‌گذاری مجدد نکنید. به‌جایش
  `0009_…sql` بنویسید.
- در حالی که کد در همان لحظه در دیتابیس می‌نویسد ساختار را تغییر ندهید (اجراکننده
  `BEGIN IMMEDIATE` می‌گیرد، ولی نوشتن‌های برنامه ممکن است وسط تغییر ساختار شکست بخورند)؛
  `db:migrate` را با کد جدید و پیش از restart اجرا کنید، و برای مهاجرت‌های طولانی اول سرویس را
  متوقف کنید.
- مهاجرت `down` وجود ندارد. برای عبور از یک تغییر ساختار باید snapshot پیش از به‌روزرسانی را
  بازیابی کنید (بخش ۷).

بررسی پس از اجرا:

```bash
cd /opt/cookella && sudo -u cookella npm run db:migrate   # second run: applied = [], skipped = 0001..000N
```

---

## ۵. اجرای دوباره seed بی‌خطر است — با دو دام در محیط تولید

`npm run seed` مهاجرت‌های معوق را اعمال می‌کند و بعد کاتالوگ نمونه را بر اساس slug و کد و
ایمیل ثابت upsert می‌کند. اجرای دوم برای ردیف‌های seed‌شده گزارش
`inserted: 0, updated: 0, unchanged: N` می‌دهد، پس تکرارش امن است. اما «امن» به معنای «بی‌اثر»
نیست:

1. **حساب‌های دمو را بازنشانی می‌کند.** upsert مربوط به seed برای هر حساب `@cookella.example`
   مقدار `status: 'active'` و هش رمز seed‌شده را می‌نویسد. اگر با تعلیق آن‌ها محیط تولید را
   سخت‌سازی کرده باشید (بخش ۷ سند استقرار)، اجرای دوباره seed **شش حساب با رمزهای عمومی‌شده را
   دوباره فعال می‌کند** (از جمله `admin@cookella.example` / `CookellaAdmin!2026`). بعد از هر
   seed بلافاصله دستور تعلیق را دوباره اجرا کنید، یا اصلاً در محیط تولید seed نکنید.
2. **ردیف‌های seed‌شده‌ای را که حذف کرده‌اید برمی‌گرداند.** upsert‌ها بر اساس slug و ایمیل‌اند؛
   ردیفی که عمداً حذف کرده‌اید دوباره درج می‌شود. محتوای ساخته‌شده توسط کاربران (حساب‌هایی که
   خودتان ساخته‌اید، نظرها، کتاب آشپزی، لیست‌های خرید، آپلودها) دست‌نخورده می‌مانند.

پس در محیط تولید فقط `npm run db:migrate` را ترجیح دهید. اگر به کاتالوگ نیاز دارید، اول dry-run
بگیرید و شمارش‌ها را ببینید، بعد دستور تعلیق را دوباره اجرا کنید:

```bash
cd /opt/cookella
sudo -u cookella npm run seed -- --dry-run          # report only, writes nothing
sudo -u cookella npm run seed
# then re-suspend the demo accounts (same statement as the deployment guide)
```

`--dry-run` حالت فقط‌خواندنی نیست: کل seed را در یک تراکنش اجرا می‌کند و تغییرات **داده** را
برمی‌گرداند، ولی **مهاجرت‌های ساختاری همچنان اعمال می‌شوند** تا گزارش روی دیتابیس خالی هم
تولید شود. اول `db:migrate` را اجرا کنید تا dry-run جز گزارش چیزی تغییر ندهد. در هر حال، مهاجرت‌ها
را قبل از dry-run تمام کنید تا شمارش‌ها ساختار واقعی را نشان دهند.

---

## ۶. بازسازی PWA و نسخه کش service worker

بعد از checkout هر انتشار، همیشه `npm run pwa:build` را روی سرور اجرا کنید:
`public/manifest*.webmanifest`، `public/icons/*.png`، `public/sw.js` و `public/pwa-build.json` را
از سورس جدید بازتولید می‌کند.

چه چیزی کش را عوض می‌کند:

- نسخه کش در `sw.js` ۱۲ کاراکتر نخست SHA-256 از `SERVICE_WORKER_TEMPLATE_VERSION`، فهرست
  precache و **محتوای همان فایل‌های precache‌شده** زیر `public/` است. قطعی است و timestamp ندارد.
- build id مربوط به Next **ورودی نیست**. انتشاری که فقط کد React/TS/مسیرها را عوض کند،
  `sw.js` بایت‌به‌بایت یکسان تولید می‌کند — `cacheVersion` ثابت می‌ماند، مرورگرها worker را
  دوباره نصب نمی‌کنند و `activate` کش‌های قدیمی را پاک نمی‌کند.
- اثر عملی: ناوبری‌ها network-first هستند، پس HTML فوراً به‌روز می‌شود. بخش کهنه فقط پوسته
  precache‌شده (`/offline.html`، CSS/JS مربوط به PWA، آیکون‌ها، manifestها) و صفحه‌های دستور پخت
  کش‌شده در زمان اجراست. این‌ها وقتی همان نشانی دوباره گرفته شوند یا نسخه عوض شود تازه می‌شوند.
- اگر انتشاری به تغییر اجباری نسخه نیاز دارد، راه درست یک تغییر در مخزن است: یا محتوای یکی از
  فایل‌های precache (مثلاً `public/styles/pwa.css`) را عوض کنید، یا
  `SERVICE_WORKER_TEMPLATE_VERSION` را در `src/server/pwa/service-worker.ts` بالا ببرید.
  `public/sw.js` را دستی ویرایش نکنید — تولیدشده و commit‌شده است، پس ویرایش در build بعدی از بین
  می‌رود.

بررسی پس از استقرار:

```bash
cd /opt/cookella
sudo -u cookella grep -m1 cacheVersion public/pwa-build.json
```

مطمئن شوید nginx فایل `/sw.js` را کش نمی‌کند (بخش ۱۰ سند استقرار هدر
`Cache-Control: no-cache, max-age=0, must-revalidate` را تنظیم می‌کند). worker در زمان نصب
`skipWaiting()` صدا می‌زند، پس `sw.js` تغییریافته در بارگذاری بعدی صفحه جایگزین می‌شود؛ کلاینتی که
همچنان worker قدیمی دارد با یک hard reload پاک می‌شود.

---

## ۷. restart، بررسی‌های پس از استقرار و بازگشت

### ۷.۱ restart

```bash
sudo systemctl restart cookella
sleep 3 && systemctl is-active cookella
journalctl -u cookella -n 50 --no-pager
```

از `systemctl reload` استفاده نکنید: سرویس‌های `Type=simple` عمل reload ندارند؛ پروسه باید
دوباره راه بیفتد تا build جدید `.next` و کد checkout‌شده اثر کند.

### ۷.۲ بررسی‌های پس از استقرار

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

بعد دستی هم بررسی کنید: ورود، باز کردن یک دستور پخت، حالت آشپزی، یک لیست خرید و بخش ادمین. تنها
بعد از این‌ها انتشار را تمام‌شده اعلام کنید. اگر بررسی‌ای شکست خورد، سریع بین «اصلاح رو به جلو» و
«بازگشت» تصمیم بگیرید — restartهای مکرر به امید نتیجه متفاوت بی‌فایده است.

### ۷.۳ بازگشت (rollback)

**اگر انتشار مهاجرتی نداشته** — بازگشت فقط کد:

```bash
sudo systemctl stop cookella
cd /opt/cookella
sudo -u cookella git checkout <previous-sha>
sudo -u cookella npm ci
sudo -u cookella npm run pwa:build && sudo -u cookella npm run build
sudo systemctl start cookella
```

دیتابیس دست نمی‌خورد: کد قدیمی روی ساختار جدیدتر اجرا می‌شود. این وقتی کار می‌کند که مهاجرت
افزایشی بوده باشد؛ اگر کد جدید ستونی را تغییر نام داده یا حذف کرده که کد قدیمی می‌خواند، باید
مسیر snapshot را بروید.

**اگر انتشار ساختار را تغییر داده** — علاوه بر کد، snapshot پیش از به‌روزرسانی را هم بازیابی کنید:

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

هشدارهای بازگشت:

- **مهاجرت `down` وجود ندارد.** بازیابی snapshot تنها راه پشتیبانی‌شده برای برگرداندن یک تغییر
  ساختار است، و همه نوشته‌های پس از snapshot را دور می‌ریزد (ثبت‌نام‌ها، نظرها، کتاب آشپزی،
  ردیف‌های آپلود). پیش از بازیابی این پنجره از دست رفتن داده را اعلام کنید و اول از وضعیت
  **فعلی** پشتیبان بگیرید تا بعداً بتوانید ردیف‌ها را نجات دهید:
  `sudo -u cookella npm run backup -- --db /var/lib/cookella/cookella.db --dir /var/lib/cookella/backups`.
- `npm run restore` نیاز دارد سرویس متوقف باشد؛ اتصال‌های باز همچنان inode قدیمی را نگه می‌دارند.
- بعد از بازیابی دیتابیس قدیمی با کد قدیمی، `db:migrate` را اجرا **نکنید** (مهاجرت‌هایی که از آن‌ها
  برمی‌گردید دوباره اعمال می‌شوند). فقط وقتی دوباره رو به جلو می‌روید migrate کنید.
- اگر بازگشت ممکن نباشد (snapshot گم‌شده یا فایل خراب)، `npm run restore` بدون دست زدن به دیتابیس
  زنده شکست می‌خورد — سایت پایین می‌ماند ولی دیتابیس خراب نمی‌شود. کد خطا را بخوانید
  (`RESTORE_BACKUP_NOT_FOUND`، `RESTORE_BACKUP_CORRUPT`، `RESTORE_FAILED`).

---

## ۸. بهداشت وابستگی‌ها

```bash
cd /opt/cookella
sudo -u cookella npm outdated
sudo -u cookella npm audit              # includes devDependencies
sudo -u cookella npm audit --omit=dev   # runtime surface only
```

قواعد:

- مخزن نسخه‌ها را دقیق پین می‌کند (`next 16.5.3`، `react 19.3.1`، `react-dom 19.3.1`،
  `typescript 7.1.2`، `@types/node 26.6.12`، `@types/react 19.3.4`) و `package-lock.json` را
  commit می‌کند. همین‌طور بمانید: نسخه را در `package.json` در یک PR عوض کنید، lock را با
  `npm install` بازتولید کنید، diff آن را مرور کنید و با `npm ci` استقرار دهید. هرگز روی سرور
  `npm install <pkg>@latest` اجرا نکنید — کد در حال اجرا همان چیزی است که `package-lock.json`
  قفل کرده است.
- `npm audit fix` ممکن است lock را بازنویسی کند؛ آن را در یک شاخه اجرا کنید و تصمیم را به تست‌ها و
  بررسی تایپ بسپارید. `npm audit fix --force` ارتقای major انجام می‌دهد که دیگر پین‌های
  `package.json` را رعایت نمی‌کند — آن را یک ارتقای دستی بدانید، نه یک مرحله استقرار.
- روی سرور `npm update` اجرا نکنید. `node_modules/` را commit نکنید.
- ۱۹۴ فایل `.npm/_cacache` که در PR شماره ۱ commit شده باید از مخزن حذف شود
  (`git rm -r --cached .npm && rm -rf .npm` و افزودن `.npm/` به `.gitignore`). تا آن زمان هر
  checkout آن‌ها را با خود دارد و `npm ci` ممکن است کش کهنه را بخواند؛ راه‌حل موقت
  `rm -rf .npm` بعد از checkout است (بخش ۴ سند استقرار).
- برای این پشته (سه وابستگی زمان اجرا) یک مرور هفتگی `npm outdated` و یک بررسی ماهانه
  `npm audit` کافی است.

---

## ۹. نگه‌داشت داده

### ۹.۱ دیتابیس

- فایل زنده: `/var/lib/cookella/cookella.db` به‌همراه فایل‌های جانبی `-wal` و `-shm` هنگام اجرا.
  فایل‌های WAL می‌توانند بزرگ شوند؛ SQLite خودشان را checkpoint می‌کند. پشتیبان‌گیری آن‌ها را کوچک
  نمی‌کند.
- snapshotها: `/var/lib/cookella/backups/cookella-<timestamp>.db`. نگه‌داشت وظیفه cron شماست
  (بخش ۱۴ سند استقرار ۱۴ روز را نگه می‌دارد). اگر داده مهم است نسخه بیرونی هم اضافه کنید:
  `rsync -a /var/lib/cookella/backups/ backup@offsite:/srv/cookella-backups/`.
- کاتالوگ seed، حساب‌های دمو و تنظیمات زمان اجرا در همان فایل‌اند؛ پس snapshot بیرونی تنها مسیر
  بازیابی شما برای ویرایش‌های تصادفی تنظیمات هم هست (هر نوشتن ادمین در `audit_log` ثبت می‌شود که
  به بازسازی «چه چیزی عوض شد» کمک می‌کند).

### ۹.۲ آپلودها

- مسیر: `/var/lib/cookella/uploads/<kind>/<yyyy>/<mm>/<uuid>.<ext>`؛ فقط از راه
  `GET|HEAD /api/uploads/<storage-key>` سرو می‌شوند؛ سقف ۵ MiB برای هر فایل (۸ MiB برای ورودی
  تشخیص تصویری)؛ نوع، پسوند و امضای فایل اعتبارسنجی می‌شود و HTML/JS/SVG ممکن نیست.
- ردیف‌های فراداده در جدول `upload_attachments` هستند (`storage_key`، `url`، `owner_id`،
  `size_bytes`، `created_at`). نظرها از طریق `photo_attachment_id` به آن‌ها ارجاع می‌دهند.
- **هیچ پاک‌سازی خودکاری وجود ندارد.** هیچ چیزی طبق زمان‌بندی فایل یا ردیفی را حذف نمی‌کند. اگر
  سیاست نگه‌داشت لازم دارید، آن را آگاهانه پیاده کنید:
  ۱. اول از دیتابیس پشتیبان بگیرید،
  ۲. فایل‌های بدون ردیف را پیدا کنید:
     `find /var/lib/cookella/uploads -type f -mtime +180` و مقایسه با
     `SELECT storage_key FROM upload_attachments;` (کلیدها را در فایل بریزید و diff بگیرید — حذف
     کورکورانه اسکریپت ننویسید)،
  ۳. فایل‌ها و ردیف‌های پنجره منقضی را حذف کنید و نسخه‌ای از مجموعه حذف‌شده نگه دارید.
- آپلودها **در** snapshot دیتابیس نیستند. جدای از آن پشتیبان بگیرید (rsync، یا آرشیو کردن
  `uploads/` کنار snapshot دیتابیس) تا بعد از بازیابی، ردیف‌های `upload_attachments` به فایل‌های
  ناموجود اشاره نکنند.

### ۹.۳ نگه‌داشت پشتیبان‌ها

برنامه پیشنهادی: ۱۴ snapshot روزانه، یک snapshot هفتگی برای ۸ هفته، و یک نسخه بیرونی. cron سند
استقرار فایل‌های `cookella-*.db` قدیمی‌تر از ۱۴ روز را حذف می‌کند. بررسی کنید الگوی
`cookella-*` همان چیزی باشد که `find` شما می‌گیرد (یعنی `BACKUP_FILENAME_PREFIX` + timestamp +
`.db` در اسکریپت). هرگز نگذارید نگه‌داشت همان snapshot‌ای را حذف کند که ممکن است به آن برگردید.

---

## ۱۰. پایش (monitoring)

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

یک هشدار ساده بدون سرویس بیرونی با cron:

```cron
*/5 * * * * root curl -fsS -o /dev/null --max-time 5 http://127.0.0.1:3000/ || logger -t cookella-health "health check failed"
```

(در وضعیت هدف `/` کد ۳۰۷ برمی‌گرداند و `curl -f` هر 2xx/3xx را موفق می‌داند. اگر می‌خواهید
محتوای پاسخ را هم بسنجید، از `/en` و کد `200` استفاده کنید.)

آستانه‌هایی که ارزش اتصال به هر سامانه پایشی را دارند: پشتیبان قدیمی‌تر از ۲۶ ساعت، فضای آزاد
کمتر از ۱۵٪ روی والیوم داده، خالی نبودن `journalctl -u cookella -p err` بعد از استقرار، و نرخ
502 در nginx بیشتر از صفر.

---

## ۱۱. جابه‌جایی مسیر دیتابیس (`COOKELLA_DB`)

هرگز فایل زنده SQLite را `mv` نکنید و `-wal` آن را جا نگذارید — تراکنش‌های commit‌شده‌ای که هنوز
در لاگ هستند از دست می‌روند. دو روش پشتیبانی‌شده:

**روش ترجیحی — snapshot بگیرید، snapshot را جابه‌جا کنید، متغیر محیطی را عوض کنید.**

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

**روش جایگزین — توقف، سپس جابه‌جایی همه فایل‌ها با هم.** با سرویس متوقف، فایل‌های
`cookella.db`، `cookella.db-wal` و `cookella.db-shm` (اگر هستند) را در یک عملیات
(`mv old/cookella.db* new/`) به پوشه جدید منتقل کنید و بعد `COOKELLA_DB` را عوض کنید. انتقال
فایل‌های جانبی همراه با فایل اصلی، تراکنش‌های checkpoint‌نشده را حفظ می‌کند؛ انتقال تنها `.db` این
کار را نمی‌کند.

بررسی‌های بعدی:

- اجرای `db:migrate` پس از جابه‌جایی تأیید می‌کند مسیر جدید خوانده می‌شود و به‌روز است (فیلد
  `database: <new path>` را چاپ می‌کند).
- `backup` و `restore` پرچم‌های `--db` (و `--dir`) می‌گیرند؛ ردیف‌های cron و هر اسکریپتی هم باید
  به‌روز شوند، وگرنه پشتیبان‌گیری همچنان از فایل قدیمی و کهنه snapshot می‌گیرد. مسیر قدیمی را
  جست‌وجو کنید:
  `grep -rn 'cookella.db' /etc/cron.d /etc/cookella /etc/systemd/system /opt/cookella/scripts`.
- فایل قدیمی را تا یک روز بعد از سرو دهی مسیر جدید نگه دارید، بعد آگاهانه حذف کنید (همراه
  فایل‌های جانبی‌اش).
- آپلودها مسیر جداگانه‌ای دارند (`/opt/cookella/data/uploads` از طریق symlink) و `COOKELLA_DB`
  روی آن‌ها اثری ندارد.

---

## ۱۲. آهنگ وصله‌های امنیتی

| آهنگ | کار |
| --- | --- |
| خودکار / هفتگی | به‌روزرسانی‌های امنیتی سیستم‌عامل: `sudo apt-get update && sudo apt-get upgrade`، یا فعال کردن `unattended-upgrades` برای مخزن security. وصله Node و nginx را وقتی انجام دهید که سایت وسط استقرار نباشد. |
| هفتگی | `npm outdated`؛ مرور سریع `npm audit` و رفع موارد critical از طریق PR. بررسی `journalctl -u cookella -p err`، تازگی پشتیبان، فضای دیسک. بررسی `certbot renew --dry-run`. |
| ماهانه | بررسی کامل `npm audit` (شامل devDependencies)، ارتقای minor مربوط به nginx/Node روی یک کپی staging، مرور `audit_log` برای فعالیت‌های غیرمنتظره ادمین. |
| سه‌ماهه | بازبینی major مربوط به Node (روی خط LTS فعلی بمانید)، PR تازه‌سازی وابستگی‌ها، تمرین بازیابی: جدیدترین snapshot را در مسیری جدا بازیابی کنید و تست‌ها را روی آن اجرا کنید. |
| به‌ازای هر انتشار | هر تغییر وابستگی، Node یا nginx به‌صورت PR با `npm test`، `npx tsc --noEmit` و `npm run build` سبز می‌آید و با ترتیب بخش ۳ مستقر می‌شود. |

نکته سخت‌سازی: در محیط تولید نباید حساب‌های دموی seed فعال بمانند (بخش ۵)، سایت فقط HTTPS باشد
(کوکی‌های نشست `Secure` هستند)، و `127.0.0.1:3000` هرگز افشا نشود (بخش ۱۱ سند استقرار).

---

## ۱۳. چک‌لیست انتشار (بر پایه PR و CHANGELOG)

`CHANGELOG.md` هنوز در مخزن نیست — آن را اضافه کنید و برای هر انتشار یک ورودی الزامی کنید.
ورودی‌ها کوتاه باشند: تاریخ، commit/PR، چه چیزی عوض شد، آیا مهاجرتی اجرا شد، آیا دارایی‌های
`public/` عوض شدند، نام snapshot بازگشت.

**پیش از ادغام (نویسنده + بازبین)**

- [ ] PR دامنه `docs/COOKELLA-PRODUCT-REQUIREMENTS.md` را فقط همان‌قدر که توافق شده تغییر
      می‌دهد؛ کار خارج از دامنه ندارد (مثلاً ویدیوهای آشپزی با هوش مصنوعی که صریحاً به تعویق افتاده).
- [ ] `npm test` محلی سبز است (درخت تحویل‌شده ۷۱۵ تست با ۱ خطای آیکون گم‌شده
      `public/icons/icon-192.png` داشت؛ اول `npm run pwa:build`).
- [ ] `npx tsc --noEmit` بدون خطا.
- [ ] `npm run pwa:build` و بعد `npm run build` (یک `next build` واقعی) موفق‌اند.
- [ ] اگر مهاجرت اضافه شده: فقط فایل جدید (`000N_…`)، بدون ویرایش `0001`–`0008`، از نظر
      `DROP`/`ALTER` مخرب بازبینی شده، و روی کپی داده تولید اجرا شده است.
- [ ] اگر `public/` عوض شده: آیکون‌ها/manifestها/sw.js بازتولید و در جایی که ردیابی می‌شوند
      commit شده‌اند (یا CI آن‌ها را می‌سازد).
- [ ] هیچ `.npm/`، `data/`، `node_modules/` یا `.next/` در commit نیست.
- [ ] یادداشت انتشار نوشته شده: SHA، خلاصه، مهاجرت بله/خیر، snapshot بازگشت.

**روی سرور (استقراردهنده)**

- [ ] پشتیبان پیش از به‌روزرسانی گرفته و نامش ثبت شده (`PREVIOUS_COMMIT` هم نوشته شده).
- [ ] `git checkout <sha>` + `npm ci` + در صورت وجود `rm -rf .npm`.
- [ ] `npm run db:migrate` یا `applied: []` می‌دهد یا فقط فایل‌های جدید مورد انتظار.
- [ ] `npm run pwa:build` و بعد `npm run build` موفق شدند؛ `cacheVersion` در `pwa-build.json`
      ثبت شد (عوض شده یا عمداً بی‌تغییر).
- [ ] `systemctl restart cookella` → `is-active` برابر `active`؛ `journalctl -p err` تمیز.
- [ ] بررسی‌های بخش ۷.۲ پاس شدند، به‌علاوه یک مرور دستی با ورود به حساب.
- [ ] پشتیبان‌ها: یک snapshot تازه وجود دارد و از زمان استقرار جدیدتر است.
- [ ] CHANGELOG/یادداشت انتشار با SHA و تاریخ مستقرشده به‌روز شد.

**اگر چیزی شکست خورد**

- [ ] طبق بخش ۷.۳ برگردید؛ در PR/issue ثبت کنید کدام مرحله شکست خورد؛ سرور را در وضعیت استقرار
      نیمه‌کاره رها نکنید.
