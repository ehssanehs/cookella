# مستندات Cookella — نسخهٔ فارسی

Cookella یک پلتفرم بین‌المللی و دوزبانه (انگلیسی `ltr` / فارسی `rtl`) برای آموزش آشپزی و کشف
غذاست که توسط AI Development Orchestrator تحویل داده شده است
(PR [#1](https://github.com/ehssanehs/cookella/pull/1)، شاخهٔ `orchestrator/run-3qj038s6`).

پشتهٔ فنی: Next.js 16.5.3 (App Router) + React 19.3.1 + TypeScript 7.1.2، Node.js نسخهٔ ۲۴ یا
بیشتر (SQLite داخلی با `node:sqlite`، بدون ORM، بدون پایگاه‌دادهٔ بیرونی، بدون کلید API و بدون
تماس شبکه‌ای در زمان اجرا)، npm.

> **وضعیت تحویل (پس از کامیت `2dc55c0` به‌روزرسانی شد).** لایهٔ وب حالا ساخته و اجرا می‌شود:
> `src/app/layout.tsx` (روت‌لایوت با `lang`/`dir`)، `src/proxy.ts`، `next.config.mjs`،
> `npm run build` واقعی (ابتدا PWA و سپس `next build`)، `npm start` برابر `next start`، صفحهٔ
> خانهٔ `/[locale]`، مسیرهای `/sitemap.xml` و `/robots.txt`، `npx tsc --noEmit` با صفر خطا و
> `npm test` برابر ۷۱۸/۷۱۸. اجرای دود روی `next start` برای `/en`، `/fa`، `/en/countries`،
> `/fa/categories`، `/en/search`، `/en/recipes/ghormeh-sabzi`، `/robots.txt` و `/sitemap.xml`
> کد ۲۰۰ برگرداند؛ `/` با ۳۰۷ به `/en` ریدایرکت می‌شود؛ `/fa` خروجی
> `<html lang="fa" dir="rtl">` دارد. شکاف‌های باقی‌ماندهٔ محصولی (صفحه‌های کتاب آشپزی، خرید،
> برنامهٔ وعده، پروفایل، ارسال‌ها، بازبینی و مدیریت؛ مصرف کد بازیابی رمز؛ `POST /api/uploads`؛
> اعتماد به پراکسی برای محدودکنندهٔ نرخ) در `00-qa-code-review.md` بخش «وضعیت رفع» آمده است.

## فهرست مستندات

| # | مستند | برای چه |
| --- | --- | --- |
| 00 | [00-qa-code-review.md](fa/00-qa-code-review.md) | بازبینی کیفیت کد PR #1: شواهد اجراشده، نقاط قوت، موانع، ترتیب رفع |
| 01 | [01-features-and-capabilities.md](fa/01-features-and-capabilities.md) | قابلیت‌ها و فنیوچرز، به‌همراه فایل‌های پیاده‌ساز هر بخش |
| 02 | [02-deployment-linux.md](fa/02-deployment-linux.md) | استقرار عملیاتی روی لینوکس (systemd + nginx + TLS + پشتیبان‌گیری) |
| 03 | [03-deployment-cpanel.md](fa/03-deployment-cpanel.md) | استقرار روی cPanel (Setup Node.js App / Passenger) و محدودیت‌هایش |
| 04 | [04-deployment-aapanel.md](fa/04-deployment-aapanel.md) | استقرار روی aaPanel (Node project، Supervisor، reverse proxy، SSL) |
| 05 | [05-updates-and-maintenance.md](fa/05-updates-and-maintenance.md) | به‌روزرسانی‌های آینده: نحوهٔ اعمال، بررسی، و بازگشت |
| 06 | [06-discovery-and-search.md](fa/06-discovery-and-search.md) | راهنمای کاربر: کشورها، منطقه‌ها، دسته‌ها، ماژول‌های خانه، جست‌وجو |
| 07 | [07-recipes-and-cooking.md](fa/07-recipes-and-cooking.md) | راهنمای کاربر: صفحهٔ دستور، مقیاس/واحدها، حالت آشپزی، SEO و آفلاین |
| 08 | [08-account-cookbook-shopping-meal-plans.md](fa/08-account-cookbook-shopping-meal-plans.md) | راهنمای کاربر: حساب، تنظیمات، کتاب آشپزی، لیست خرید، برنامهٔ وعده |
| 09 | [09-community-reviews-submissions-moderation.md](fa/09-community-reviews-submissions-moderation.md) | راهنمای کاربر: امتیاز، نظر، شبکۀ اجتماعی، ارسال دستور، بازبینی |
| 10 | [10-admin-and-operations.md](fa/10-admin-and-operations.md) | راهنمای بهره‌بردار: تنظیمات مدیر، دسترسی‌ها، پرداخت، سهمیهٔ AI، پشتیبان |

نسخهٔ انگلیسی: [`README.md`](../README.md).

برای هر مستند یک فایل `.sha256` و برای همهٔ فایل‌ها `SHA256SUMS.txt` ساخته شده است.

## نکات پایه‌ای که در همهٔ مستندها تکرار شده‌اند

- **داده**: فایل SQLite در `COOKELLA_DB` یا `./data/cookella.db`؛ آپلودها در `./data/uploads`
  (سقف ۵ مگابایت برای هر فایل، با فهرست مجاز MIME)؛ پشتیبان‌ها در `./data/backups`؛ پوشهٔ `data/`
  در `.gitignore` است.
- **دستورها**: `npm test` (node --test)، `npm run db:migrate -- --db <path>`، `npm run seed`،
  `npm run backup`، `npm run restore`، `npm run build` (فقط asset‌های PWA)، و پس از رفع شکاف‌ها:
  `npx next build` و `npx next start`.
- **زبان‌ها**: مسیریابی با `/en` و `/fa`؛ فارسی راست‌به‌چپ رندر می‌شود.
- **خارج از محدوده**: ویدیوی آشپزی تولیدشده با AI (بخش ۵ نیازمندی‌ها به تعویق افتاده — هیچ ویدیویی
  ساخته، رندر یا ذخیره نمی‌شود).
