# ۰۴ — استقرار Cookella روی aaPanel

> **به‌روزرسانی (کامیت `2dc55c0` روی `orchestrator/run-3qj038s6`):** موانع تحویل که در این راهنما توصیف شده‌اند رفع شدند — `npm test` برابر ۷۱۸/۷۱۸، `npx tsc --noEmit` صفر خطا، `npm run build` هر دو مرحلهٔ PWA و `next build` را اجرا می‌کند، و اجرای دود برای `/en`، `/fa`، `/en/countries`، `/fa/categories`، `/en/search`، `/en/recipes/ghormeh-sabzi`، `/robots.txt` و `/sitemap.xml` کد ۲۰۰ برگرداند و صفحهٔ فارسی `<html lang="fa" dir="rtl">` دارد. هرجا در این راهنما نوشته شده شکافی باز است، همان یافته‌ای است که از آن زمان بسته شده؛ فهرست کامل و شکاف‌های باقی‌مانده در `00-qa-code-review.md` بخش «وضعیت رفع» آمده است.


این راهنما توضیح می‌دهد چطور Cookella را روی یک سرور لینوکسی که با **aaPanel** و **Nginx** مدیریت می‌شود بالا بیاوریم: Node.js نسخهٔ ۲۴، کد برنامه در مسیر `/www/wwwroot/cookella`، پوشهٔ دادهٔ پایدار در `/www/data/cookella`، پروسه‌ای که با Supervisor/daemon روی `127.0.0.1:3000` گوش می‌دهد، یک reverse proxy روی پورت‌های ۸۰ و ۴۴۳ با گواهی Let's Encrypt، و یک وظیفهٔ زمان‌بندی‌شده (Cron) برای پشتیبان‌گیری از SQLite.

Cookella به هیچ دیتابیس بیرونی و هیچ API key نیاز ندارد. تنها چیزهایی که لازم است، یک runtime با **Node.js ≥ 24** و یک **دیسک پایدار** برای دیتابیس SQLite، آپلودهای کاربران و نسخه‌های پشتیبان است.

> **اول بخش ۱ را بخوانید.** این تحویل به‌صورت فعلی قابل استقرار نیست: build مربوط به Next.js خراب است. تمام مراحل بعد از بخش «قبل از استقرار» فرض می‌کند اصلاحات فهرست‌شده انجام شده است. اگر آن‌ها را انجام ندهید، برنامه بلافاصله خارج می‌شود و در عمل دارید کد را دیباگ می‌کنید، نه پنل را.

---

## ۱. قبل از استقرار — شکاف‌های شناخته‌شده (بازدارنده)

موارد زیر بر اساس بررسی خود همین شاخه (PR) است، نه حدس. پیش از عمومی‌کردن سایت، این‌ها را در مخزن (یا در یک PR جداگانه) رفع کنید.

| حوزه | وضعیت بررسی‌شده | کاری که باید انجام شود |
| --- | --- | --- |
| build نکست | دستور `npx next build` با خطای **«doesn't have a root layout»** شکست می‌خورد؛ فایل `src/app/layout.tsx` وجود ندارد | یک root layout اضافه کنید که `<html lang>` و `<body>` را رندر کند (و `dir="rtl"` را برای زبان فارسی درست مدیریت کند). |
| کامپوننت‌های کلاینت | *(بازبینی مجدد — کاری لازم نیست)* دستور `'use client'` از قبل خط اول `AuthForm`، `CookingMode` و `IngredientList` است؛ بقیهٔ کامپوننت‌ها هوک ندارند. | در کامپوننت‌های آینده که هوک یا state دارند این دستور را نگه دارید. |
| تایپ‌اسکریپت | `npx tsc --noEmit` تعداد **۲۷۰ خطا** گزارش می‌دهد | خطاها را رفع کنید؛ با `ignoreBuildErrors` مستقر نکنید. |
| اسکریپت build | `npm run build` و `npm run pwa:build` فقط دارایی‌های PWA را در `public/` می‌سازند و **Next.js را build نمی‌کنند** | بعد از افزودن یک build واقعی برای Next (مثلاً یک اسکریپت `build:next` یا اصلاح خود `build`)، هر دو را اجرا کنید: ابتدا دارایی‌های PWA و سپس build نکست. |
| اسکریپت start | `npm start` فایل `src/index.ts` را اجرا می‌کند که همان اسکلت اولیه است و فقط یک پیام چاپ می‌کند | اجرای production را به `next start` متصل کنید (بخش ۱۱). |
| تنظیمات | فایل `next.config.*` در مخزن وجود ندارد | در صورت نیاز به header، دامنهٔ تصویر یا `output: "standalone"`، آن را بسازید. |
| دارایی‌های تست | یک تست به‌دلیل نبودِ `public/icons/icon-192.png` در PR شکست می‌خورد | آیکون را commit کنید (یا در CI با build مربوط به PWA بسازید) تا `npm test` سبز شود. |
| بهداشت مخزن | **۱۹۴ فایل از `.npm/_cacache`** در گیت commit شده‌اند | کش npm را از گیت حذف کنید؛ اگر برای نصب آفلاین لازم است، فقط روی دیسک نگه دارید. |
| endpoint سلامت | مسیر `/api/health` وجود ندارد | یکی اضافه کنید یا از `/en` به‌عنوان معیار دسترسی‌پذیری استفاده کنید (بخش ۱۵). |

**تا زمانی که این موارد حل نشده، دستورهای این راهنما را اجرا نکنید.** همهٔ بخش‌های بعدی، پیکربندی production موردنظر را توصیف می‌کنند و پس از قابل‌build شدن کد کار می‌کنند.

یک نکتهٔ امنیتی را هم در نظر داشته باشید: seed چند **حساب نمایشی با رمزهای عمومی** می‌سازد (مثلاً `admin@cookella.example` با رمز `CookellaAdmin!2026`). پیش از عمومی شدن سایت، رمزها را عوض کنید یا حساب‌ها را حذف کنید.

---

## ۲. معماری هدف

```
اینترنت → :80 / :443 (Nginx، سایت aaPanel، Let's Encrypt)
              │  reverse proxy
              ▼
      127.0.0.1:3000 (Node 24، Next.js)
              │
              ├── /www/data/cookella/cookella.db      دیتابیس SQLite  (COOKELLA_DB)
              ├── /www/data/cookella/uploads          آپلود کاربران (symlink)
              └── /www/data/cookella/backups          نسخه‌های پشتیبان زمان‌دار
```

- **فقط ۸۰ و ۴۴۳ عمومی هستند.** پورت ۳۰۰۰ فقط روی loopback گوش می‌دهد و هرگز در فایروال باز نمی‌شود.
- **پوشهٔ کد قابل جایگزینی است، پوشهٔ داده نه.** به همین دلیل دیتابیس بیرون از `/www/wwwroot/cookella` قرار می‌گیرد.
- Node از طریق مدیر نسخهٔ Node.js در aaPanel نصب و انتخاب می‌شود تا ابزارهای خود پنل آن را ببینند.

---

## ۳. پیش‌نیازها

- یک سرور لینوکسی (Ubuntu/Debian یا CentOS/Alma/Rocky) با aaPanel نصب‌شده و دسترسی root یا مدیر پنل.
- یک دامنه با رکورد A/AAAA که به این سرور اشاره کند (برای Let's Encrypt لازم است).
- **Node.js ≥ 24.** نسخهٔ ۲۰ پشتیبانی نمی‌شود (چون `node:sqlite` ندارد). نسخه‌های ۲۲.۱۳ به بالا و ۲۳.۴ به بالا بدون flag کار می‌کنند؛ لانچر `scripts/node-run.mjs` فقط برای ۲۲.۵ تا ۲۲.۱۲ و ۲۳.۰ تا ۲۳.۳ پرچم `--experimental-sqlite` را اضافه می‌کند. اگر ۲۴ را نصب کنید، این موضوع اصلاً پیش نمی‌آید.
- حدود ۱ گیگابایت RAM آزاد (اوج مصرف در build نکست است)، ۱ تا ۲ گیگابایت دیسک برای کد و `node_modules`، به‌علاوهٔ فضای رشد داده‌ها.
- دسترسی خروجی HTTPS برای `npm ci`، یا کش موجود در `.npm/` مخزن برای نصب آفلاین.
- توصیه‌شده است: فایروال/security group ارائه‌دهندهٔ ابری هم‌زمان با فایروال aaPanel تنظیم شود (هر دو باید ۸۰/۴۴۳ را باز کنند).

نام منوها در نسخه‌های مختلف aaPanel 8.x کمی فرق دارد. نام‌های این راهنما بر اساس رابط انگلیسی نسخه‌های اخیر 8.x است؛ اگر در پنل شما گزینه‌ای مثل **Website → Node Project** به‌جای **Project → Node project** دیدید، آن را تقریبی بدانید و معادلش را پیدا کنید.

---

## ۴. نصب Node.js 24

1. در aaPanel به **App Store** بروید.
2. افزونهٔ **Node.js version manager** را پیدا کنید (در بعضی نسخه‌ها با نام Node.js Manager) و اگر نصب نیست، نصبش کنید.
3. در مدیر نسخه‌ها، **v24.x** را نصب کنید (آخرین 24.x موجود). aaPanel آن را زیر `/www/server/nodejs/<version>/` قرار می‌دهد.
4. باینری و نسخه را تأیید کنید:

```bash
/www/server/nodejs/v24.0.0/bin/node -v
```

اگر مدیر نسخه‌ها هنوز 24.x را نشان نمی‌دهد (کاتالوگ آن عقب‌تر از upstream است)، Node 24 را در Terminal با `nvm` نصب کنید و مسیر مطلق را یادداشت کنید:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.nvm/nvm.sh
nvm install 24
which node     # مثلاً /root/.nvm/versions/node/v24.x.y/bin/node
```

در هر دو حالت، **مسیر مطلق `node` را ثبت کنید**؛ همین مسیر را در پیکربندی Supervisor (بخش ۱۱) به‌عنوان مفسر فرمان به کار می‌آوریم. همیشه با خود باینری بررسی کنید و به `node -v` تکیه نکنید، چون shell پنل و کاربر سایت ممکن است `PATH` متفاوتی ببینند.

---

## ۵. ساخت سایت

1. در aaPanel به **Website** و سپس **Add site** بروید (در رابط جدید بعضی نسخه‌ها همین پنجره زیر **Website → PHP Project** با گزینهٔ static هم در دسترس است).
2. **Domain**: دامنهٔ خودتان، مثلاً `cookella.example.com`.
3. **PHP version**: گزینهٔ **static / pure-static** را انتخاب کنید (برچسب‌ها فرق دارد: «Static»، «Pure static»، «No PHP»). Cookella یک برنامهٔ Node است و باید **نه** با PHP-FPM سرو شود.
4. در این پنجره دیتابیس نسازید و FTP هم ایجاد نکنید.
5. ثبت کنید. aaPanel معمولاً docroot را در مسیر `/www/wwwroot/cookella.example.com` می‌سازد. کد را آنجا نمی‌گذاریم؛ Cookella از `/www/wwwroot/cookella` اجرا می‌شود.

قرار دادن کد در `/www/wwwroot/cookella` (نه در docroot) عمدی است: docroot سایت استفاده‌ای ندارد و همهٔ ترافیک از proxy می‌گذرد. هرگز پوشهٔ پروژه را مستقیماً به‌عنوان سایت استاتیک سرو نکنید؛ این کار `data/`، فایل‌های `.env` و سورس کد را در معرض دید قرار می‌دهد.

اگر aaPanel شما در این بخش فقط سایت PHP پیشنهاد می‌دهد، همان را با یک گزینهٔ static/PHP بسازید و در بخش ۱۳ بلوک `location /` تولیدشده را با reverse proxy عوض کنید. تنظیم PHP پس از proxy شدن همهٔ درخواست‌ها بی‌اثر است.

---

## ۶. قرار دادن کد روی سرور

روش ترجیحی: clone در `/www/wwwroot/cookella`.

```bash
mkdir -p /www/wwwroot
cd /www/wwwroot
git clone --depth 1 -b <branch> https://github.com/ehssanehs/cookella.git cookella
cd cookella
git rev-parse --short HEAD   # کامیت مستقرشده را یادداشت کنید
```

اگر مخزن یا شاخه خصوصی است، از ماشینی با دسترسی کافی clone کنید و آپلود کنید، یا در **Files** پنل یک آرشیو بفرستید و استخراج کنید. هش کامیت را یادداشت کنید؛ تنها پاسخ مطمئن به پرسش «الان چه چیزی مستقر است» همین است.

نکته‌ها:

- ازگذاشتن اطلاعات ورود در URL (`https://user:token@...`) در تاریخچهٔ shell خودداری کنید. از deploy key استفاده کنید یا فقط آرشیو را منتقل کنید.
- در حال حاضر کش npm (`.npm/`) در PR commit شده است؛ اگر clone نمی‌کنید، آن را از آپلود کنار بگذارید:

```bash
rsync -av --exclude node_modules --exclude .npm --exclude .git --exclude 'data/*.db*' \
  ./cookella/ /www/wwwroot/cookella/
```

- پوشهٔ `data/` در `.gitignore` است، پس `git pull` آن را پاک نمی‌کند؛ اما clone تازه یا آپلود مجدد پاکش می‌کند. دقیقاً به همین دلیل دیتابیس و آپلودها در `/www/data/cookella` هستند (بخش ۷).

---

## ۷. نصب وابستگی‌ها با `npm ci`

در aaPanel به **Terminal** بروید (یا از SSH استفاده کنید):

```bash
cd /www/wwwroot/cookella
export PATH=/www/server/nodejs/v24.0.0/bin:$PATH   # یا مسیری که در بخش ۴ ثبت کردید
node -v
npm -v
npm ci
```

- مسیر `PATH` را با مسیر واقعی Node 24 جایگزین کنید.
- `npm ci` به `package-lock.json` نیاز دارد (موجود است) و اگر با `package.json` همگام نباشد اجرا نمی‌شود؛ هدف همین است: ساخت درخت وابستگی بازتولیدپذیر.
- از `--omit=dev` استفاده نکنید: build تولیدی به `typescript` و زنجیرهٔ ابزار Next نیاز دارد که اینجا در devDependencies هستند.
- نصب آفلاین: مخزن یک کش از پیش پرشده دارد، پس `npm ci --offline --cache /www/wwwroot/cookella/.npm` روی سروری که به registry دسترسی ندارد کار می‌کند. در مراحل بعدی هم فقط جایی که اسکریپت به npm تکیه می‌کند همین پرچم‌ها را اضافه کنید؛ خود اسکریپت‌های پروژه نیازی ندارند.
- نصب را با root (یا کاربر پنل) اجرا کنید و سپس در بخش ۸ مالکیت را یک‌بار درست کنید. اگر برنامه با کاربر `www` اجرا می‌شود، `node_modules` با مالکیت root باقی نگذارید.

پیش از ادامه، مطمئن شوید runtime می‌تواند SQLite را باز کند:

```bash
node scripts/node-run.mjs -e "require('node:sqlite')"
# انتظار: node:sqlite import OK (Node v24.x.y)
```

اگر اینجا خطا گرفتید، نسخهٔ Node اشتباه است. همین حالا درستش کنید، نه بعد از حلقهٔ ریستارت.

---

## ۸. متغیرهای محیطی

Cookella فقط **یک** متغیر محیطی برای ذخیره‌سازی می‌خواند: `COOKELLA_DB`. هیچ فایل `.env.example` در مخزن نیست و هیچ secret اجباری وجود ندارد.

| متغیر | مقدار | چرا |
| --- | --- | --- |
| `COOKELLA_DB` | `/www/data/cookella/cookella.db` | دیتابیس را بیرون از پوشهٔ کد نگه می‌دارد تا استقرار مجدد آن را پاک نکند. |
| `NODE_ENV` | `production` | حالت استاندارد production در Next.js. |
| `PORT` | `3000` | اختیاری؛ پورت در خط فرمان هم پاس داده می‌شود که صریح‌تر و ترجیح‌داده‌شده است. |

یک محدودیت مهم در این تحویل: **مسیر ریشهٔ آپلودها با متغیر محیطی قابل تنظیم نیست**. کد آن را به‌صورت `<project root>/data/uploads` حل می‌کند. برای اینکه آپلودها هم بیرون از پوشهٔ کد بمانند، آن را **symlink** کنید (بخش ۹). پوشهٔ پشتیبان‌ها هم به‌صورت پیش‌فرض `<project root>/data/backups` است و فقط با پرچم `--dir` قابل تغییر است، نه با متغیر محیطی.

`COOKELLA_DB` را کجا تنظیم کنیم؟

- در **Project → Node project** (یا **Website → Node Project**) یک فیلد متغیرهای محیطی (`KEY=VALUE` در هر خط) وجود دارد. تمیزترین جا همین است، چون پنل آن را به پروسهٔ در حال اجرا تزریق می‌کند.
- اگر پروسه را با **Supervisor** اجرا می‌کنید، آن را در خط `environment=` پیکربندی Supervisor بگذارید (بخش ۱۱).
- به `.env` تکیه نکنید و فرض نگیرید که بارگذاری می‌شود: runtime نکست فایل‌های `.env` را می‌خواند، اما دستورهای shell شما (`db:migrate`، `seed`، `backup`) نمی‌خوانند و در نتیجه این دو مسیر بی‌صدا به دیتابیس‌های مختلف اشاره می‌کنند. export در shell به‌علاوهٔ متغیر پنل را با هم استفاده کنید و در cron همیشه `--db` را صریح بدهید.

امن‌ترین بررسی — همهٔ دستورهای مدیریتی را با `--db` صریح اجرا کنید تا هیچ‌چیز به محل تنظیم متغیر وابسته نباشد:

```bash
cd /www/wwwroot/cookella
export COOKELLA_DB=/www/data/cookella/cookella.db
npm run db:migrate -- --db "$COOKELLA_DB"
```

---

## ۹. ساخت پوشه‌های دادهٔ پایدار

یک مالک برای runtime انتخاب کنید — کاربر متداول سایت در aaPanel **`www`** است. درخت داده را بسازید و به همان کاربر بدهید:

```bash
mkdir -p /www/data/cookella/uploads /www/data/cookella/backups
chown -R www:www /www/data/cookella
chmod 750 /www/data/cookella /www/data/cookella/uploads /www/data/cookella/backups
```

سپس مسیر ثابت آپلودها را به آن لینک کنید تا آپلودها در بازنشانی کد سالم بمانند:

```bash
mkdir -p /www/wwwroot/cookella/data
rmdir /www/wwwroot/cookella/data/uploads 2>/dev/null || true
ln -s /www/data/cookella/uploads /www/wwwroot/cookella/data/uploads
chown -h www:www /www/wwwroot/cookella/data/uploads
```

بررسی کنید که لینک درست است و کاربر runtime می‌تواند در آن بنویسد:

```bash
ls -l /www/wwwroot/cookella/data/uploads
sudo -u www test -w /www/wwwroot/cookella/data/uploads && echo "uploads writable by www"
```

و مطمئن شوید درخت کد برای `www` خوانا است و هرجا لازم است نوشتنی:

```bash
chown -R www:www /www/wwwroot/cookella
```

پس از ساخته شدن دیتابیس، `chmod 640` روی آن و `chmod 700` روی `backups` را در نظر بگیرید؛ فایل‌های پشتیبان دادهٔ کاربران را دارند.

چرا مسیر دیتابیس اهمیت دارد: با مسیر پیش‌فرض `./data/cookella.db`، دیتابیس داخل پروژه است. هر استقرار مجددی که پوشهٔ پروژه را جایگزین کند، دیتابیس و همهٔ حساب‌های کاربران را با خود می‌برد. تنظیم `COOKELLA_DB=/www/data/cookella/cookella.db` این حالت خرابی را حذف می‌کند؛ و لینک آپلود در بالا تصاویر را هم امن نگه می‌دارد.

---

## ۱۰. اجرای migration و seed

migrationها مرتب، تراکنشی و idempotent هستند؛ seed کاتالوگ دوزبانهٔ نمونه را upsert می‌کند و migrationهای باقی‌مانده را هم اعمال می‌کند. هر دو را با کاربر runtime اجرا کنید تا مالکیت فایل‌ها درست باشد:

```bash
cd /www/wwwroot/cookella
sudo -u www env COOKELLA_DB=/www/data/cookella/cookella.db \
  npm run db:migrate -- --db /www/data/cookella/cookella.db

sudo -u www env COOKELLA_DB=/www/data/cookella/cookella.db \
  npm run seed -- --db /www/data/cookella/cookella.db
```

- `--dry-run` فقط گزارش می‌دهد و چیزی نمی‌نویسد — برای نگاه اول مناسب است:

```bash
sudo -u www env COOKELLA_DB=/www/data/cookella/cookella.db npm run seed -- --dry-run --db /www/data/cookella/cookella.db
```

- اگر دیتابیس production کاربران واقعی دارد، seed را با آن اجرا نکنید: seed حساب‌های نمایشی با رمزهای عمومی می‌سازد. اگر روی دیتابیس production seed کردید، همان لحظه رمزها را عوض کنید یا حساب‌ها را حذف کنید (و ورود ادمین را در `/en/login` بررسی کنید).
- تأیید:

```bash
ls -l /www/data/cookella/cookella.db
```

در حالی که برنامه اجراست، فایل‌های کنار آن (`-wal` و `-shm`) هم دیده می‌شوند (حالت WAL)؛ طبیعی‌اند و پس از خاموشی تمیز از بین می‌روند. پشتیبان‌گیری از `VACUUM INTO` استفاده می‌کند، پس هیچ‌وقت به این فایل‌های کنار نیاز ندارد.

---

## ۱۱. build و اجرای پروسه

### ۱۱.۱ ترتیب build

اسکریپت‌های فعلی: `npm run build` (که همان `npm run pwa:build` است) فقط دارایی‌های PWA را در `public/` می‌نویسد و **برنامهٔ Next.js را build نمی‌کند**. بعد از اعمال اصلاحات بخش ۱، ترتیب اجرا در production چنین است:

```bash
cd /www/wwwroot/cookella
export PATH=/www/server/nodejs/v24.0.0/bin:$PATH
npm run pwa:build        # ساخت manifest ها، آیکون‌ها و service worker در public/
npx next build           # build واقعی production نکست (پس از اصلاح layout و خطاهای تایپ)
```

اگر `npx next build` باز هم «doesn't have a root layout» داد، یعنی اصلاح بخش ۱ اعمال نشده — همین‌جا متوقف شوید.

روی VPS کوچک حافظهٔ build را در نظر بگیرید؛ اگر پروسه کشته شد، با یک swap موقت build کنید یا جای دیگری build بگیرید و `.next/` را کپی کنید.

### ۱۱.۲ فرمان اجرا

پس از اینکه اسکریپت start به Next اشاره کرد، هر دو شکل کار می‌کند:

```bash
npm run start -- -p 127.0.0.1:3000
```

یا به‌صورت صریح و مستقل از `package.json`:

```bash
npx next start -p 127.0.0.1:3000
```

قید `127.0.0.1` همان چیزی است که پروسهٔ Node را از رابط عمومی دور نگه می‌دارد. آن را روی `0.0.0.0` نبندید و بعد امیدوار باشید فایروال کافی است.

### ۱۱.۳ اجرا زیر Supervisor/daemon

aaPanel دو راه تا حدی هم‌پوشان برای زنده نگه داشتن پروسهٔ Node دارد. **یکی** را انتخاب کنید — معمولاً قابلیت Node project خود پنل — و همان برنامه را هم‌زمان زیر هر دو اجرا نکنید (دو شنونده روی پورت ۳۰۰۰ یعنی دومی که دیرتر شروع شود می‌میرد و پنل خطای گمراه‌کننده نشان می‌دهد).

**گزینهٔ الف — Project → Node project (ترجیحی در aaPanel)**

1. aaPanel → **Project** (در نسخه‌های جدید: **Website → Node Project**).
2. یک پروژه اضافه کنید: نام `cookella`، مسیر `/www/wwwroot/cookella`، کاربر `www`، نسخهٔ Node برابر **24.x**، فرمان شروع `npx next start -p 127.0.0.1:3000` (یا `npm run start -- -p 127.0.0.1:3000`)، پورت `3000`، و متغیر محیطی `COOKELLA_DB=/www/data/cookella/cookella.db`.
3. گزینهٔ **auto-start / daemon** را روشن کنید، ذخیره کنید و بعد **Start** را بزنید.
4. تأیید: `ss -ltnp | grep 3000` باید یک `LISTEN` روی `127.0.0.1:3000` متعلق به پروسهٔ Node نشان دهد.

بعضی نسخه‌های aaPanel برای پروژهٔ Node خودکار reverse proxy می‌سازند. بعداً آن را بررسی کنید (بخش ۱۲) — بلوک تولیدشده معمولاً `client_max_body_size 6m` ندارد و آپلودهای بالاتر از حد پیش‌فرض با خطای 413 رد می‌شوند.

**گزینهٔ ب — Supervisor (وقتی فرم Node project پنل در دسترس نیست یا سیاست restart دقیق‌تری می‌خواهید)**

1. aaPanel → **App Store** → اگر **Supervisor Manager** (در بعضی نسخه‌ها فقط Supervisor) نصب نیست، نصبش کنید.
2. یک برنامه اضافه کنید:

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

به مسیر مطلق `node` و مقدار `PATH` در خط `environment=` دقت کنید. Supervisor پروفایل shell شما را نمی‌خواند؛ بدون `PATH` هم `npm` و هم `node` «command not found» می‌دهند و برنامه در حلقهٔ ریستارت می‌افتد.

3. ابتدا پوشهٔ لاگ را بسازید و به `www` بدهید:

```bash
mkdir -p /www/data/cookella/logs && chown -R www:www /www/data/cookella/logs
```

4. ذخیره کنید، سپس start و autostart را فعال کنید. وضعیت سالم `RUNNING` است، نه `BACKOFF` یا `FATAL`.

اگر پروسه شروع شود و در کمتر از یک ثانیه خارج شود، علت تقریباً همیشه build است (بخش ۱) یا `PATH`/مفسر — پیش از هر کاری فایل لاگ را ببینید.

---

## ۱۲. پیکربندی reverse proxy

1. aaPanel → **Website** → روی دامنه کلیک کنید → **Config** (یا ویرایشگر فایل پیکربندی سایت).
2. فایل پیکربندی را باز کنید. aaPanel آن را در `/www/server/panel/vhost/nginx/<domain>.conf` نگه می‌دارد و ویرایشگر پنل همان فایل را ویرایش می‌کند.
3. بلوک `location /` تولیدشده (یا proxy خودکار پروژهٔ Node) را با مورد زیر جایگزین کنید و دستورهای `server_name`، `listen` و SSL را که aaPanel مدیریت می‌کند دست‌نخورده نگه دارید:

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name cookella.example.com;

    # سقف آپلود برنامه ۵ مگابایت است؛ کمی فضای اضافه برای بستهٔ multipart.
    client_max_body_size 6m;

    # دارایی‌های استاتیک Next را در لاگ دوباره ثبت نکنیم.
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

4. ذخیره کنید و Nginx را reload کنید. در پنل از **Reload** استفاده کنید، یا در ترمینال `nginx -t && nginx -s reload`. تست سینتکس را **قبل از** reload انجام دهید تا سایت پایین نیاید.

نکته‌ها:

- دستور **`client_max_body_size 6m`** باید در سطح `server` باشد، نه فقط داخل location، تا رفتار 413 قابل پیش‌بینی باشد. Cookella سقف آپلود را در کد ۵ مگابایت تعیین کرده (`MAX_UPLOAD_BYTES = 5 * 1024 * 1024`)؛ ۶ مگابایت جای پوشش multipart را می‌گذارد. اگر از proxy خودکار «Project → Node project» هم استفاده می‌کنید، بررسی کنید این دستور در *آن* بلوک server وجود دارد یا نه — بلوک تولیدشده معمولاً چیزی تنظیم نمی‌کند و مقدار پیش‌فرض (۱ مگابایت) اعمال می‌شود که خودش را به‌شکل خطای 413 در آپلود تصویر نشان می‌دهد.
- یک سرور استاتیک جدا برای پوشهٔ پروژه اضافه نکنید. فقط `/_next/static/` در بالا می‌تواند مستقیماً پاسخ بگیرد؛ در حالت پیش‌فرض proxy کردن همه‌چیز هم اشکالی ندارد و ناهماهنگی کش در زمان استقرار را حذف می‌کند.
- هدرهای `Upgrade`/`Connection` بی‌ضررند و اگر روزی `next dev` را پشت همین proxy اجرا کنید، HMR و اتصال دیباگر را ممکن می‌کنند. در production خالص می‌توانید حذفشان کنید.
- `proxy_buffering off` پاسخ‌های بزرگ آپلود و جریان‌های داده را قابل پیش‌بینی نگه می‌دارد؛ در ترافیک بسیار بالا کمی از throughput کم می‌کند که مورد Cookella نیست.
- پس از reload: `curl -I http://127.0.0.1:3000/` (مستقیم) و `curl -I https://cookella.example.com/` (از طریق Nginx) هر دو باید پاسخ دهند. اگر مستقیم جواب نداد، پروسه پایین است. اگر مستقیم درست بود و proxied پاسخ 502 داد، proxy به پورت اشتباه اشاره می‌کند.

---

## ۱۳. گواهی SSL با Let's Encrypt

1. aaPanel → **Website** → روی دامنه → **SSL**.
2. **Let's Encrypt** را انتخاب کنید، دامنه را برگزینید و درخواست بدهید. دامنه باید از قبل به این سرور resolve شده باشد و پورت ۸۰ از اینترنت عمومی در دسترس باشد (برای چالش HTTP-01؛ در زمان صدور، سایت نباید رمزدار یا پشت proxy دیگری باشد).
3. پس از صدور، **Force HTTPS** را فعال کنید تا درخواست‌های پورت ۸۰ به ۴۴۳ هدایت شوند.
4. اختیاری: HSTS اضافه کنید (`max-age=31536000; includeSubDomains`) — وقتی مطمئن شدید تمدید گواهی خودکار کار می‌کند.
5. aaPanel برای Let's Encrypt یک cron تمدید خودکار می‌سازد؛ وجود آن را در **Cron** بررسی کنید. بدون تمدید، پس از حدود ۹۰ روز سایت هشدار گواهی نشان می‌دهد.

کوکی نشست از طریق اتصال proxied صادر می‌شود؛ چون `X-Forwarded-Proto` را تنظیم کرده‌اید، برنامه می‌تواند آن را `Secure` علامت بزند. مرحلهٔ SSL در پنل رفتار برنامه را تغییر نمی‌دهد.

---

## ۱۴. فایروال و نمایش پورت‌ها

سطح عمومی باید **فقط ۸۰ و ۴۴۳** باشد.

1. aaPanel → **Security** → **Firewall**: مطمئن شوید ۸۰ و ۴۴۳ مجاز هستند و ۳۰۰۰ در فهرست مجاز **نیست**. اگر ممکن است، پورت مدیریت خود aaPanel را هم فقط به IPهای خودتان محدود کنید.
2. Security group ارائه‌دهندهٔ ابری (AWS/آلیون/هتزنر/…): همان قاعده. فایروال aaPanel و security group ابری مستقل‌اند؛ پورتی که در یکی بسته و در دیگری باز باشد، در عمل باز است.
3. تأیید کنید پروسه فقط روی loopback است:

```bash
ss -ltnp | grep ':3000'
# انتظار: LISTEN 0 ... 127.0.0.1:3000
```

اگر `0.0.0.0:3000` یا `[::]:3000` دیدید، فرمان شروع اشتباه است — به بخش ۱۱.۲ برگردید و روی `127.0.0.1:3000` ببندید. proxy نکست نیازی ندارد برنامه روی رابط عمومی گوش دهد.

4. از بیرون سرور بررسی کنید که پورت ۳۰۰۰ در دسترس نیست: `curl --max-time 5 http://<server-ip>:3000/` باید timeout بخورد یا رد شود، نه اینکه صفحهٔ HTML برگرداند.

---

## ۱۵. لاگ‌ها

| چه چیزی | کجا |
| --- | --- |
| خروجی استاندارد برنامه (Supervisor) | `/www/data/cookella/logs/cookella.out.log` |
| خطاهای برنامه (Supervisor) | `/www/data/cookella/logs/cookella.err.log` |
| لاگ‌های Node project | در پنل Project → Node project نمایش داده می‌شود و در مسیری که خود پروژه نشان می‌دهد نوشته می‌شود |
| دسترسی Nginx | `/www/wwwlogs/<domain>.log` |
| خطای Nginx | `/www/wwwlogs/<domain>.error.log` |
| عملیات پنل | aaPanel → **Logs** |

بررسی‌های مفید:

```bash
tail -n 100 /www/data/cookella/logs/cookella.err.log
tail -f /www/wwwlogs/cookella.example.log
nginx -t && nginx -s reload
```

در این تحویل **هیچ endpoint ای به نام `/api/health` وجود ندارد**. برای بررسی دسترسی‌پذیری از `/en` (یا `/fa`) استفاده کنید:

```bash
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/en
```

افزودن یک endpoint سلامت کار درستی است؛ تا آن زمان، مانیتور کردن `/en` به‌علاوهٔ بررسی لاگ، مبنای صادقانهٔ وضعیت است. فایل‌های لاگ بی‌حد رشد می‌کنند — وظیفهٔ بریدن لاگ aaPanel (یا `logrotate`) را برای `/www/wwwlogs/*` و چرخش بر اساس حجم را برای لاگ‌های Supervisor فعال کنید.

---

## ۱۶. پشتیبان‌گیری با Cron

`npm run backup` با `VACUUM INTO` یک نسخهٔ زمان‌دار و integrity-check شده می‌سازد، پس به فایل‌های کنار `-wal`/`-shm` نیازی ندارد. مقصد پیش‌فرض `data/backups/` است؛ با `--dir` آن را روی حجم پایدار بگذارید و با `--db` مقصد را بدون ابهام مشخص کنید.

1. aaPanel → **Cron** → **Add task** → نوع **Shell script**، ساعتی یا روزانه (برای یک سایت کوچک روزانه معمول است؛ ساعتی‌ای آرام را انتخاب کنید).
2. اسکریپت (کل سیاست نگهداری و چرخش در یک فرمان):

```bash
set -e
cd /www/wwwroot/cookella
export PATH=/www/server/nodejs/v24.0.0/bin:$PATH
export COOKELLA_DB=/www/data/cookella/cookella.db

# ۱) نسخهٔ پشتیبان (خود اسکریپت integrity را بررسی می‌کند)
sudo -u www env COOKELLA_DB="$COOKELLA_DB" \
  npm run backup -- --db "$COOKELLA_DB" --dir /www/data/cookella/backups

# ۲) نگهداری: ۱۴ روز نسخهٔ پشتیبان را نگه دار
find /www/data/cookella/backups -maxdepth 1 -name 'cookella-*.db' -mtime +14 -delete

# ۳) اختیاری: تازه‌ترین نسخه را بیرون از سرور کپی کن
# rsync -az --remove-source-files --include='cookella-*.db' --exclude='*' \
#   /www/data/cookella/backups/ backup@backup-host:/srv/cookella/
```

3. از **آپلودها** هم پشتیبان بگیرید (تصاویر دادهٔ کاربران‌اند) و هش کامیت مستقرشده را نگه دارید. پشتیبان فقط-دیتابیس، سایتی را که تصاویرش رفته برنمی‌گرداند:

```bash
tar czf /www/data/cookella/backups/uploads-$(date +%Y%m%d).tar.gz -C /www/data/cookella uploads
find /www/data/cookella/backups -name 'uploads-*.tar.gz' -mtime +14 -delete
```

4. تأیید کنید وظیفهٔ پشتیبان‌گیری حداقل یک بار اجرا شده است (لاگ تسک در **Cron** و `ls -lh /www/data/cookella/backups`). یک cron که هرگز فایلی تولید نکرده، پشتیبان نیست.
5. کپی بیرون از سرور: نسخه‌ای که فقط روی همان سرور است از استقرار بد محافظت می‌کند، نه از از دست رفتن سرور. آن‌ها را به object storage یا سرور دیگری بفرستید. اگر از rsync استفاده می‌کنید، کاربر اختصاصی با کلید به کار ببرید، نه root.

نکته دربارهٔ `--db` و برنامه: پشتیبان‌گیری از دیتابیس WAL در حال اجرا با `VACUUM INTO` بی‌خطر است؛ اسکریپت نیازی به توقف پروسه ندارد. اما بازگردانی نیاز دارد.

---

## ۱۷. رویهٔ بازگردانی

`npm run restore` نسخهٔ پشتیبان را با `PRAGMA integrity_check` بررسی می‌کند، یک کپی کنار دیتابیس زنده می‌گذارد و سپس به‌صورت اتمیک جایگزینش می‌کند. شکل استفاده:

```bash
npm run restore -- data/backups/cookella-<timestamp>.db [--db /path/to/cookella.db]
```

توالی در production:

1. **پروسه را متوقف کنید** — در Project → Node project یا در Supervisor (`stop`). بازگردانی وقتی برنامه در حال اجراست می‌تواند برنامه را با inode قدیمی رها کند.
2. هر cron ای که `backup` اجرا می‌کند را متوقف کنید (یا بپذیرید که یک نسخهٔ هم‌زمان ساخته شود).
3. از دیتابیس *فعلی* (شاید خراب) یک نسخهٔ تازه بگیرید تا خودِ بازگردانی هم قابل برگشت باشد.
4. بازگردانی را با کاربر runtime و مسیرهای صریح اجرا کنید:

```bash
cd /www/wwwroot/cookella
sudo -u www env COOKELLA_DB=/www/data/cookella/cookella.db \
  npm run restore -- /www/data/cookella/backups/cookella-20261230-031500.db \
  --db /www/data/cookella/cookella.db
```

5. مالکیت فایل بازگردانده‌شده را بررسی کنید (اگر فرمان با root اجرا شد، `chown www:www`).
6. پروسه را start کنید و `/en` را بررسی کنید. اگر برنامه بالا آمد ولی دادهٔ قدیمی نشان می‌دهد، مطمئن شوید `COOKELLA_DB` هنوز به مسیر بازگردانده‌شده اشاره می‌کند و کسی `.db-wal` قدیمی را کنار آن برنگردانده است — نسخه‌های `VACUUM INTO` تک‌فایلی هستند، پس فایل‌های کنارِ دیتابیس زنده باید حذف یا چرخش داده شوند.

هرگز `uploads/` را از پشتیبان دیتابیس بازنگردانید؛ آن یک tar جداگانه است که در بخش ۱۶ گرفتید. آن را در `/www/data/cookella/` استخراج کنید و دقت کنید که مسیر `uploads/uploads` نسازد.

---

## ۱۸. پایش مصرف دیسک

چیزهایی که رشد می‌کنند: فایل SQLite، آپلودها، پشتیبان‌ها، لاگ‌ها، `node_modules`، پوشهٔ build یعنی `.next/`، و (اگر commit شده باشد) کش npm.

```bash
df -h /                      # کلی
du -sh /www/data/cookella/*  # تفکیک داده
du -sh /www/wwwroot/cookella/node_modules /www/wwwroot/cookella/.next
ls -lah /www/data/cookella/backups | tail
```

- پایش دیسک/CPU پنل aaPanel را فعال کنید تا پیش از پر شدن دیسک هشدار بگیرید. پر شدن دیسک باعث شکست نوشتن در SQLite و پاسخ 500 در برنامه می‌شود.
- سیاست نگهداری بخش ۱۶ حجم پشتیبان‌ها را محدود می‌کند. اگر `uploads/` رشد کرد طبیعی است؛ سیاست سهمیه (quota) را در محصول تعریف کنید، نه با حذف دستی فایل‌ها.
- نسخه‌های `VACUUM INTO` تقریباً هم‌اندازهٔ دیتابیس‌اند؛ ۱۴ نسخهٔ روزانه از دیتابیس ۲۰۰ مگابایتی حدود ۲.۸ گیگابایت می‌شود. نگهداری را بر اساس دیسک خود تنظیم کنید.
- اگر `.npm/_cacache` هنوز در مخزن commit شده است، بعد از نصب از درخت کاری حذفش کنید (`rm -rf .npm`) — فقط برای نصب آفلاین به کار می‌آید و حجیم است.

---

## ۱۹. به‌روزرسانی (استقرار مجدد) — چک‌لیست

1. کامیت فعلی را یادداشت کنید و پشتیبان بگیرید (یا منتظر پشتیبان روزانه بمانید، اما پیش از migration حتماً دستی بگیرید).
2. پروسه را متوقف کنید.
3. `git pull` (یا آپلود مجدد) در `/www/wwwroot/cookella`. پوشهٔ داده دست‌نخورده است چون بیرون از درخت است و `data/` در `.gitignore`.
4. `npm ci` — در production هرگز `npm install` نزنید: `ci` بازتولیدپذیر است و lockfile کهنه را رد می‌کند.
5. `npm run db:migrate -- --db /www/data/cookella/cookella.db` (migrationها idempotent هستند).
6. `npm run pwa:build` و سپس `npx next build`.
7. پروسه را start کنید، `/en` را بررسی کنید و لاگ خطا را ببینید.
8. اگر استقرار شکست خورد، کامیت را برگردانید و — فقط اگر migration ویرانگر بود — نسخهٔ پشتیبان پیش از استقرار را با توالی stop-restore-start بخش ۱۷ بازگردانید.

مرحلهٔ ۶ را به این بهانه که «کد عوض نشده» حذف نکنید: `.next/` کهنه با `node_modules` جدید، منبع کلاسیک خطاهای 500 پس از ارتقای وابستگی‌هاست.

---

## ۲۰. عیب‌یابی

| نشانه | علت محتمل | راه‌حل |
| --- | --- | --- |
| سرویس در حلقهٔ ریستارت است یا در کمتر از یک ثانیه خارج می‌شود | برنامه هرگز build نشده: نبود root layout و ۲۷۰ خطای TypeScript — بخش ۱. یا `npm run start` هنوز به اسکلت `src/index.ts` اشاره می‌کند. | اصلاحات بخش ۱ را اعمال کنید؛ فرمان شروع را `npx next start -p 127.0.0.1:3000` بگذارید؛ خطای واقعی را در stderr ببینید. |
| `Cannot find module 'node:sqlite'` یا `ERR_UNKNOWN_BUILTIN_MODULE` | نسخهٔ Node اشتباه. نسخهٔ ۲۰ چنین ماژولی ندارد؛ ۲۲.۵ تا ۲۲.۱۲ و ۲۳.۰ تا ۲۳.۳ به `--experimental-sqlite` نیاز دارند و لانچر فقط وقتی این نسخه‌ها را تشخیص دهد پرچم را اضافه می‌کند. | در مدیر نسخهٔ Node.js نسخهٔ ۲۴ را انتخاب کنید و در Supervisor مسیر مطلق `/www/server/nodejs/v<24>/bin/node` را در `command` بگذارید. تست `node:sqlite` بخش ۷ را دوباره اجرا کنید. |
| `EACCES: permission denied` روی دیتابیس، `uploads/` یا `backups/` | پوشه‌ها با root ساخته شده‌اند، یا پروسه با `www` روی `/www/data/cookella` با مالکیت root اجرا می‌شود، یا لینک آپلودها به مقصدی با مالکیت root اشاره می‌کند. | `chown -R www:www /www/data/cookella`؛ `chown -h www:www /www/wwwroot/cookella/data/uploads`؛ برای هر مسیر `sudo -u www test -w ...`. |
| خطای **502 Bad Gateway** از Nginx | عدم تطابق پورت/پروسه: برنامه پایین است، روی پورت دیگری گوش می‌دهد، یا فقط روی `::1` بایند شده در حالی که proxy به `127.0.0.1` اشاره می‌کند. | `ss -ltnp \| grep 3000`؛ `curl -I http://127.0.0.1:3000/`؛ مقدار `proxy_pass` و `-p` فرمان شروع را یکی کنید؛ لاگ برنامه را برای crash ببینید. |
| خطای **413 Request Entity Too Large** در آپلود تصویر | سقف پیش‌فرض بدنه (۱ مگابایت) روی بلوک server — معمولاً روی proxy تولیدشدهٔ Node project، نه بلوکی که ویرایش کردید. | `client_max_body_size 6m;` را در سطح `server` بگذارید؛ `nginx -t && nginx -s reload`؛ تأیید کنید فایل درست در پوشهٔ vhost همین دامنه را ویرایش کرده‌اید. |
| پس از ریبوت سرور، پروژهٔ Node «not running» است | autostart فعال نیست، یا autostart در Supervisor خاموش است، یا اگر دور پنل زده‌اید، unit مربوط به systemd فعال نشده. | autostart را در Project → Node project یا Supervisor فعال کنید؛ یک‌بار ریبوت کنید و بررسی کنید؛ در Supervisor مقدار `autostart=true` را ببینید. |
| پس از start موفق، همهٔ صفحه‌ها 500 می‌دهند | `COOKELLA_DB` به پروسه نرسیده (دیتابیس در مسیر دیگری ساخته شده)، migrationها اعمال نشده، یا `.next/` خراب است. | محیط پروسه را با `ss -ltnp`/پنل مقایسه کنید، `npm run db:migrate -- --db ...` را با همان مسیر اجرا کنید، دوباره build بگیرید. |
| `npm ci` با خطای ناهماهنگی lockfile شکست می‌خورد | `package.json` و `package-lock.json` در این شاخه همگام نیستند. | lockfile را در مخزن درست کنید (استقرار جای بازتولید آن نیست)، یا محلی `npm install` بزنید و lock را commit کنید. |
| build با کمبود حافظه کشته می‌شود | VPS کوچک و اوج مصرف Next. | موقتاً swap اضافه کنید، سایت‌های دیگر را ببندید، یا جای دیگری build بگیرید و `.next/` و `node_modules` را کپی کنید. |
| خواندن پیکربندی سایت با permission denied همراه است | ویرایش فایل با کاربر غیر-root پنل. | از ویرایشگر پنل یا کاربر root استفاده کنید. |
| سایت در دسترس نیست ولی پنل سالم است | security group ابری ۸۰/۴۴۳ را بسته، DNS هنوز به سرور اشاره نمی‌کند، یا قاعدهٔ فایروال در مجموعهٔ اشتباه ثبت شده. | هر دو لایهٔ فایروال را بررسی کنید؛ `curl -I http://127.0.0.1:3000/` از خود سرور سمت برنامه را اثبات می‌کند. |

---

## ۲۱. مقایسه با لینوکس ساده + systemd

| موضوع | aaPanel (همین راهنما) | لینوکس ساده + systemd |
| --- | --- | --- |
| نسخهٔ Node | مدیر نسخه در App Store؛ پنل `PATH` را برای پروژه تزریق می‌کند | خودتان Node 24 را نصب می‌کنید (NodeSource، tarball یا nvm) و در unit قید می‌کنید |
| نگه‌داری پروسه | Project → Node project یا Supervisor Manager؛ autostart یک چک‌باکس است | یک unit به نام `.service` با `Restart=always` و `systemctl enable --now` |
| reverse proxy | ویرایش پیکربندی سایت در پنل؛ vhost توسط پنل مدیریت می‌شود | خودتان بلوک `server` را می‌نویسید و `nginx -t`/`reload` می‌زنید |
| TLS | دکمهٔ SSL → Let's Encrypt به‌علاوهٔ cron تمدید خودکار | `certbot --nginx` و تایمر systemd آن |
| پشتیبان‌گیری | منوی Cron با یک تسک shell | تایمر systemd یا `crontab -e` |
| دیباگ | نمایشگر لاگ پنل، به‌علاوهٔ همان فایل‌ها روی دیسک | `journalctl -u cookella` و همان فایل‌های لاگ |
| حالت‌های خرابی | وضعیت مدیریت‌شده توسط پنل می‌تواند از دیسک فاصله بگیرد (proxy خودکار بدون `client_max_body_size`، انتخاب نسخهٔ اشتباه Node برای پروژه، دو supervisor برای یک برنامه) | یک unit صریح و یک vhost صریح: پیش‌فرض‌های نامرئی کمتر |
| هزینه | پنل یک سرویس اضافه است که باید به‌روز نگه داشته شود | اجزای متحرک کمتر، فایل‌هایی که خودتان باید نگه دارید |

aaPanel را وقتی انتخاب کنید که همان سرور سایت‌های PHP/وب‌سایت‌های دیگر و Let's Encrypt را هم میزبانی می‌کند و می‌خواهید با کلیک مدیریتشان کنید. systemd را وقتی انتخاب کنید که تیم با unit راحت است و می‌خواهد کل runtime در کنترل نسخه باشد. در هر دو حالت، بخش‌های مخصوص برنامه در این راهنما یکسان است: Node ≥ 24، `COOKELLA_DB` بیرون از درخت کد، پورت ۳۰۰۰ فقط روی loopback، سقف ۶ مگابایت بدنه در Nginx، یک Supervisor/unit با مسیر مطلق مفسر، و پشتیبان‌هایی که از سرور خارج می‌شوند.

---

## پیوست — هر چیز کجاست

| مسیر | محتوا |
| --- | --- |
| `/www/wwwroot/cookella` | کد checkout شده، `node_modules`، `.next` |
| `/www/data/cookella/cookella.db` | دیتابیس SQLite  (`COOKELLA_DB`) |
| `/www/data/cookella/uploads` | آپلود کاربران (با symlink از `<project>/data/uploads`) |
| `/www/data/cookella/backups` | نسخه‌های `cookella-<timestamp>.db` و tar آپلودها |
| `/www/data/cookella/logs` | خروجی و خطای Supervisor |
| `/www/server/panel/vhost/nginx/<domain>.conf` | vhost که aaPanel مدیریت می‌کند |
| `/www/wwwlogs/<domain>.log` | لاگ دسترسی/خطای Nginx |
| `/www/server/nodejs/<version>/bin/node` | باینری Node 24 انتخاب‌شده در مدیر نسخه |

اسناد مرتبط: `01` تا `03` در همین پوشه به محصول، راه‌اندازی محلی و تست می‌پردازند. این سند فقط استقرار روی aaPanel را پوشش می‌دهد و فرض می‌کند آن اصلاحات انجام شده‌اند.
